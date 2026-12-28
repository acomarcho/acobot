import { join } from 'node:path';
import { envFile, home, name, read, run, type Manager } from './service-common.ts';

const marker = '# Managed by acobot install';
const file = join(home, '.config/systemd/user', name + '.service');
const system = (...args: string[]) => run('systemctl', '--user', ...args);
const show = (property: string) => system('show', name, '-p', property, '--value');
const quote = (value: string) => JSON.stringify(value.replaceAll('%', '%%'));
const managed = (text: string) => text.startsWith(marker);

export const systemd: Manager = {
  file,
  render: ({ node, main, working, path, port, tmpdir }) =>
    [
      marker,
      '[Unit]',
      'Description=acobot',
      '[Service]',
      'WorkingDirectory=' + working,
      'Environment=' + quote('PATH=' + path),
      'Environment=ACOBOT_PORT=' + port,
      ...(tmpdir ? ['Environment=' + quote('TMPDIR=' + tmpdir)] : []),
      'EnvironmentFile=-' + envFile,
      'ExecStart=' + quote(node) + ' ' + quote(main),
      'Restart=always',
      'RestartSec=2',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n'),
  saved() {
    const text = read(file);
    return {
      port: text.match(/^Environment=ACOBOT_PORT=(\d+)$/m)?.[1],
      path: text.match(/^Environment="PATH=(.+)"$/m)?.[1],
      working: text.match(/^WorkingDirectory=(.+)$/m)?.[1],
    };
  },
  managed,
  // The second kind is from scripts/stable.sh.
  replaceable: (text) => managed(text) || /^ExecStart=.+ apps\/server\/src\/main\.ts$/m.test(text),
  // Lets the service start at boot, before anyone has logged in.
  prepare: () => void run('loginctl', 'enable-linger'),
  state: () => show('ActiveState'),
  startup: () => show('UnitFileState'),
  pid: () => Number(show('MainPID')),
  enable() {
    system('daemon-reload');
    system('enable', '--quiet', name);
  },
  restart: () => void system('restart', name),
  stop: () => void system('stop', name),
  disable: () => void system('disable', '--now', name),
  reload: () => void system('daemon-reload'),
  logs: () => run('journalctl', '--user', '-u', name, '-n', '100', '--no-pager'),
  inside: () => read('/proc/self/cgroup').includes('/' + name + '.service'),
  installApart() {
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
  },
};
