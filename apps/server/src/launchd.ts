import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { envFile, home, name, root, run, type Manager } from './service-common.ts';

const marker = '<!-- Managed by acobot install -->';
const file = join(home, 'Library/LaunchAgents', name + '.plist');
const logFile = (label: string) => join(home, 'Library/Logs', label + '.log');

type Value = string | number | boolean | Value[] | { [key: string]: Value };
const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
function xml(value: Value): string {
  if (typeof value === 'string') return `<string>${escape(value)}</string>`;
  if (typeof value === 'number') return `<integer>${value}</integer>`;
  if (typeof value === 'boolean') return `<${value}/>`;
  if (Array.isArray(value)) return ['<array>', ...value.map(xml), '</array>'].join('\n');
  const entries = Object.entries(value).map(([key, item]) => `<key>${escape(key)}</key>\n${xml(item)}`);
  return ['<dict>', ...entries, '</dict>'].join('\n');
}
// Interactive, because launchd slows down the processor and disk use of other jobs, and with it what agents run.
const plist = (label: string, job: { [key: string]: Value }) =>
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
${marker}
<plist version="1.0">
${xml({
  Label: label,
  ...job,
  RunAtLoad: true,
  ProcessType: 'Interactive',
  StandardOutPath: logFile(label),
  StandardErrorPath: logFile(label),
})}
</plist>
`;

// The session of the person at the screen. Claude Code's login is in the keychain, which only opens there.
const domain = () => 'gui/' + process.getuid!();
const target = (label: string) => domain() + '/' + label;
const launchctl = (...args: string[]) => run('launchctl', ...args);
// Empty when launchd does not have the job. Its own fields have one tab, those of what is inside it have more.
function inspect(label: string) {
  const { status, stdout } = spawnSync('launchctl', ['print', target(label)], { encoding: 'utf8' });
  return status === 0 ? stdout : '';
}
const field = (job: string, key: string) => job.match(new RegExp(`^\\t${key} = (.+)$`, 'm'))?.[1];
const pid = (label: string) => Number(field(inspect(label), 'pid') ?? 0);
// launchctl can return before the job is gone, and the same label cannot be loaded until it is.
async function unload(label: string) {
  if (!inspect(label)) return;
  launchctl('bootout', target(label));
  for (let i = 0; i < 100 && inspect(label); i++) await delay(100);
  if (inspect(label)) throw new Error('launchd did not stop ' + label + '.');
}
const managed = (text: string) => text.includes(marker);

// Whether `child` was started by `ancestor`, or by something it started. `table` has a pid and its parent's on each line.
// launchd names the job in XPC_SERVICE_NAME, but a shell sets that to 0 for what it runs.
export function descends(table: string, child: number, ancestor: number) {
  const parents = new Map(table.split('\n').map((line) => line.trim().split(/\s+/).map(Number) as [number, number]));
  for (let pid: number | undefined = child; pid; pid = parents.get(pid)) if (pid === ancestor) return true;
  return false;
}

export const launchd: Manager = {
  file,
  render: ({ node, main, working, path, port, tmpdir }) =>
    plist(name, {
      ProgramArguments: [node, main],
      WorkingDirectory: working,
      EnvironmentVariables: {
        PATH: path,
        ACOBOT_PORT: String(port),
        ...(tmpdir ? { TMPDIR: tmpdir } : {}),
        // launchd cannot read an environment file. The server does it itself, see env.ts.
        ACOBOT_ENV_FILE: envFile,
      },
      KeepAlive: true,
      ThrottleInterval: 2,
    }),
  saved() {
    if (!existsSync(file)) return {};
    const { EnvironmentVariables: env, WorkingDirectory: working } = JSON.parse(
      run('plutil', '-convert', 'json', '-o', '-', file),
    );
    return { port: env?.ACOBOT_PORT, path: env?.PATH, working };
  },
  managed,
  replaceable: managed,
  prepare() {
    for (const folder of ['LaunchAgents', 'Logs']) mkdirSync(join(home, 'Library', folder), { recursive: true });
  },
  state() {
    const job = inspect(name);
    if (!job) return 'inactive';
    return field(job, 'pid') ? 'active' : 'activating';
  },
  startup() {
    if (!existsSync(file)) return '';
    return new RegExp(`"${name}" => (disabled|true)`).test(launchctl('print-disabled', domain()))
      ? 'disabled'
      : 'enabled';
  },
  pid: () => pid(name),
  // A loaded job keeps the plist it was loaded with, so the old one has to go. Restart loads the new one.
  async enable() {
    await unload(name);
    launchctl('enable', target(name));
  },
  restart() {
    if (!existsSync(file)) throw new Error('Not installed. Run npx acobot@latest install.');
    if (inspect(name)) launchctl('kickstart', '-k', target(name));
    else launchctl('bootstrap', domain(), file);
  },
  stop: () => unload(name),
  // What starts it is the plist, which is removed or put back after this.
  disable: () => unload(name),
  reload() {},
  logs: () => run('tail', '-n', '100', logFile(name)),
  inside() {
    const service = pid(name);
    return !!service && descends(run('ps', '-axo', 'pid=,ppid='), process.pid, service);
  },
  async installApart() {
    const label = 'acobot-install';
    if (pid(label)) throw new Error('An install is already running.');
    await unload(label);
    // Not in LaunchAgents, or it would run again at every login.
    const job = join(root, label + '.plist');
    mkdirSync(root, { recursive: true });
    rmSync(logFile(label), { force: true });
    const env = ['PATH', 'TMPDIR', 'ACOBOT_PORT'].flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []));
    writeFileSync(
      job,
      plist(label, {
        ProgramArguments: [process.execPath, '--env-file-if-exists=' + envFile, process.argv[1], 'install'],
        EnvironmentVariables: Object.fromEntries(env),
      }),
    );
    try {
      launchctl('bootstrap', domain(), job);
    } finally {
      // launchd has read it. This process may not live to remove it later, as the install stops the service.
      rmSync(job);
    }
    let state = inspect(label);
    while (state && (field(state, 'pid') || field(state, 'runs') === '0')) {
      await delay(500);
      state = inspect(label);
    }
    await unload(label);
    if (field(state, 'last exit code') !== '0') throw new Error('Install failed. See ' + logFile(label));
  },
};
