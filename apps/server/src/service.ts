import { execFileSync } from 'node:child_process';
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
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv } from 'node:util';

// Match scripts/stable.sh. The development server has a different port.
const STABLE_PORT = 5375;
const home = homedir();
const name = 'acobot-stable';
const unit = join(home, '.config/systemd/user', name + '.service');
const root = join(home, '.local/share/acobot');
const current = join(root, 'current');
const envFile = join(home, '.acobot/env');
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
const run = (program: string, ...args: string[]) =>
  execFileSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const system = (...args: string[]) => run('systemctl', '--user', ...args);
const marker = '# Managed by acobot install';
const cli = 'node_modules/acobot/apps/server/src/cli.js';

export function servicePort(clientPort?: string) {
  const port = Number(
    clientPort ||
      parseEnv(read(envFile)).ACOBOT_PORT ||
      read(unit).match(/^Environment=ACOBOT_PORT=(\d+)$/m)?.[1] ||
      (!existsSync(unit) && process.env.ACOBOT_PORT) ||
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
  system('restart', name);
  const url = 'http://127.0.0.1:' + servicePort();
  for (let i = 0; i < 60; i++) {
    await delay(250);
    const response = await fetch(url + '/api/health', { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (!response?.ok) continue;
    const health = (await response.json().catch(() => null)) as { pid?: number } | null;
    if (health?.pid && health.pid === Number(system('show', name, '-p', 'MainPID', '--value')))
      return { service: name, url };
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
function install() {
  if (!read('/proc/self/cgroup').includes('/' + name + '.service')) return installHere();
  const job = 'acobot-install';
  const pass = ['PATH', 'TMPDIR', 'ACOBOT_PORT'].filter((key) => process.env[key]).map((key) => '--setenv=' + key);
  try {
    run(
      'systemd-run',
      ...['--user', '--collect', '--quiet', '--wait', '--unit=' + job, '--property=EnvironmentFile=-' + envFile],
      ...pass,
      ...[process.execPath, process.argv[1], 'install'],
    );
  } catch {
    throw new Error('Install failed. See journalctl --user -u ' + job);
  }
  return lifecycle.status();
}
async function installHere() {
  const old = read(unit);
  if (old && !old.startsWith(marker) && !/^ExecStart=.+ apps\/server\/src\/main\.ts$/m.test(old))
    throw new Error('Unexpected service file: ' + unit);
  const port = servicePort();
  const enabled = old && system('show', name, '-p', 'UnitFileState', '--value') === 'enabled';
  const running = system('show', name, '-p', 'ActiveState', '--value') === 'active';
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
  run('loginctl', 'enable-linger');
  mkdirSync(root, { recursive: true });
  mkdirSync(dirname(unit), { recursive: true });
  const release = mkdtempSync(join(root, 'release-'));
  const priorPath = old.match(/^Environment="PATH=(.+)"$/m)?.[1] ?? '';
  const path = [
    ...new Set(
      [dirname(process.execPath), dirname(bin), ...priorPath.split(':'), ...(process.env.PATH ?? '').split(':')].filter(
        (p) => p.startsWith('/') && !p.includes('/node_modules/'),
      ),
    ),
  ].join(':');
  const quote = (value: string) => JSON.stringify(value.replaceAll('%', '%%'));
  // Relative database paths and their uploads must stay outside disposable releases.
  const db = parseEnv(read(envFile)).ACOBOT_DB;
  const working = db && !db.startsWith('/') ? old.match(/^WorkingDirectory=(.+)$/m)?.[1] : undefined;
  const config = [
    marker,
    '[Unit]',
    'Description=acobot',
    '[Service]',
    'WorkingDirectory=' + (working ?? home),
    'Environment=' + quote('PATH=' + path),
    'Environment=ACOBOT_PORT=' + port,
    ...(process.env.TMPDIR ? ['Environment=' + quote('TMPDIR=' + process.env.TMPDIR)] : []),
    'EnvironmentFile=-' + envFile,
    'ExecStart=' + quote(process.execPath) + ' ' + quote(join(current, 'node_modules/acobot/apps/server/src/main.js')),
    'Restart=always',
    'RestartSec=2',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
  let switched = false;
  try {
    run('npm', 'install', '--prefix', release, '--no-fund', '--no-audit', 'acobot@' + version);
    writeFileSync(join(release, 'bin'), bin);
    symlinkSync(release, release + '.link');
    renameSync(release + '.link', current);
    switched = true;
    writeFileSync(unit, config);
    if (!existing) symlinkSync(target, bin);
    system('daemon-reload');
    system('enable', '--quiet', name);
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
      if (enabled) system('stop', name);
      else system('disable', '--now', name);
      rmSync(current);
      if (previous) symlinkSync(previous, current);
      if (!existing) removeCommand(bin);
      if (old) writeFileSync(unit, old);
      else rmSync(unit, { force: true });
      system('daemon-reload');
      if (old && running) system('restart', name);
    }
    rmSync(release, { recursive: true });
    throw error;
  }
}
function uninstall() {
  if (!read(unit).startsWith(marker)) throw new Error('This service is not managed by acobot install.');
  const release = installed();
  const bin = readFileSync(join(release, 'bin'), 'utf8');
  system('disable', '--now', name);
  rmSync(unit);
  system('daemon-reload');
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
  logs: () => run('journalctl', '--user', '-u', name, '-n', '100', '--no-pager'),
  status: () => ({
    service: name,
    state: system('show', name, '-p', 'ActiveState', '--value'),
    startup: system('show', name, '-p', 'UnitFileState', '--value'),
    port: servicePort(),
  }),
};
