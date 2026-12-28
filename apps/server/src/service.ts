import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv } from 'node:util';
import { launchd } from './launchd.ts';
import { envFile, home, name, read, root, run } from './service-common.ts';
import { systemd } from './systemd.ts';

// Match scripts/stable.sh. The development server has a different port.
const STABLE_PORT = 5375;
const current = join(root, 'current');
const cli = 'node_modules/acobot/apps/server/src/cli.js';

export function managerFor(platform: string) {
  if (platform === 'linux') return systemd;
  if (platform === 'darwin') return launchd;
  throw new Error('acobot runs on Linux and macOS, not on ' + platform + '.');
}
const manager = managerFor(process.platform);

export function servicePort(clientPort?: string) {
  const port = Number(
    clientPort ||
      parseEnv(read(envFile)).ACOBOT_PORT ||
      manager.saved().port ||
      (!existsSync(manager.file) && process.env.ACOBOT_PORT) ||
      STABLE_PORT,
  );
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid ACOBOT_PORT.');
  return port;
}
function removeCommand(bin: string) {
  if (lstatSync(bin, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(bin) === join(current, cli))
    rmSync(bin);
}

function binPath() {
  const path = process.env.PATH?.split(':').filter((p) => p.startsWith('/') && !p.includes('/node_modules/')) ?? [];
  const local = join(home, '.local/bin');
  mkdirSync(local, { recursive: true });
  const bin = [local, ...path].find((dir) => {
    if (!path.includes(dir)) return false;
    try {
      accessSync(dir, constants.W_OK | constants.X_OK);
      const info = statSync(dir);
      return info.isDirectory() && info.uid === process.getuid!();
    } catch {
      return false;
    }
  });
  if (!bin) console.error('Open a new login shell or add ' + local + ' to PATH for the acobot command.');
  return join(bin ?? local, 'acobot');
}
async function restart() {
  manager.restart();
  const url = 'http://127.0.0.1:' + servicePort();
  for (let i = 0; i < 60; i++) {
    await delay(250);
    const response = await fetch(url + '/api/health', { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (!response?.ok) continue;
    const health = (await response.json().catch(() => null)) as { pid?: number } | null;
    if (health?.pid && health.pid === manager.pid()) return { service: name, url };
  }
  throw new Error('Service did not start. Check acobot logs.');
}
function installed() {
  const dest = readlinkSync(current);
  if (dirname(dest) !== root || !dest.startsWith(join(root, 'release-')))
    throw new Error('Unexpected install location.');
  return dest;
}
// Restarting the service ends everything running inside it. An install started from a chat is one of those, so it
// would stop halfway: nothing left to check the new version or go back to the old one. It runs as a job of its own.
async function install() {
  if (!manager.inside()) return installHere();
  await manager.installApart();
  return lifecycle.status();
}
async function installHere() {
  const old = read(manager.file);
  if (old && !manager.replaceable(old)) throw new Error('Unexpected service file: ' + manager.file);
  const saved = manager.saved();
  const port = servicePort();
  const enabled = old && manager.startup() === 'enabled';
  const running = manager.state() === 'active';
  if (
    !running &&
    (await fetch('http://127.0.0.1:' + port + '/api/health', { signal: AbortSignal.timeout(1500) }).catch(() => null))
  )
    throw new Error('Port ' + port + ' is already in use. Stop the old server before installing.');
  const previous = existsSync(current) ? installed() : undefined;
  const bin = binPath();
  const previousBin = previous && readFileSync(join(previous, 'bin'), 'utf8');
  const target = join(current, cli);
  const existing = lstatSync(bin, { throwIfNoEntry: false });
  if (existing && (!existing.isSymbolicLink() || readlinkSync(bin) !== target))
    throw new Error('Already exists: ' + bin);
  const version = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;
  if (!version) throw new Error('Install from the npm package.');
  manager.prepare();
  mkdirSync(root, { recursive: true });
  mkdirSync(dirname(manager.file), { recursive: true });
  const release = mkdtempSync(join(root, 'release-'));
  const path = [
    ...new Set(
      [
        dirname(process.execPath),
        dirname(bin),
        ...(saved.path ?? '').split(':'),
        ...(process.env.PATH ?? '').split(':'),
      ].filter((p) => p.startsWith('/') && !p.includes('/node_modules/')),
    ),
  ].join(':');
  // Relative database paths and their uploads must stay outside disposable releases.
  const db = parseEnv(read(envFile)).ACOBOT_DB;
  const working = db && !db.startsWith('/') ? saved.working : undefined;
  const config = manager.render({
    node: process.execPath,
    main: join(current, 'node_modules/acobot/apps/server/src/main.js'),
    working: working ?? home,
    path,
    port,
    tmpdir: process.env.TMPDIR,
  });
  let switched = false;
  try {
    run('npm', 'install', '--prefix', release, '--no-fund', '--no-audit', 'acobot@' + version);
    writeFileSync(join(release, 'bin'), bin);
    symlinkSync(release, release + '.link');
    renameSync(release + '.link', current);
    switched = true;
    writeFileSync(manager.file, config);
    if (!existing) symlinkSync(target, bin);
    await manager.enable();
    const result = await restart();
    if (previous) {
      try {
        if (previousBin && previousBin !== bin) removeCommand(previousBin);
        rmSync(previous, { recursive: true });
      } catch {
        console.error('Previous release remains at ' + previous);
      }
    }
    return { ...result, version, bin };
  } catch (error) {
    if (switched) {
      if (enabled) await manager.stop();
      else await manager.disable();
      rmSync(current);
      if (previous) symlinkSync(previous, current);
      if (!existing) removeCommand(bin);
      if (old) writeFileSync(manager.file, old);
      else rmSync(manager.file, { force: true });
      manager.reload();
      if (old && running) manager.restart();
    }
    rmSync(release, { recursive: true });
    throw error;
  }
}
async function uninstall() {
  if (!manager.managed(read(manager.file))) throw new Error('This service is not managed by acobot install.');
  const release = installed();
  const bin = readFileSync(join(release, 'bin'), 'utf8');
  await manager.disable();
  rmSync(manager.file);
  manager.reload();
  removeCommand(bin);
  rmSync(current);
  rmSync(release, { recursive: true });
  return { uninstalled: true, kept: join(home, '.acobot') };
}

export const lifecycle: Record<string, () => unknown> = {
  install,
  uninstall,
  restart,
  update: () => JSON.parse(run('npx', '--yes', 'acobot@latest', 'install', '--json')),
  logs: manager.logs,
  status: () => ({
    service: name,
    state: manager.state(),
    startup: manager.startup(),
    port: servicePort(),
  }),
};
