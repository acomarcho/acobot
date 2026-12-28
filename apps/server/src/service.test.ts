import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { TEMP } from './fixtures/temp.ts';
import { descends, launchd } from './launchd.ts';
import { managerFor } from './service.ts';
import { systemd } from './systemd.ts';

const settings = {
  node: '/opt/node 24/bin/node',
  main: '/home/me/main.js',
  working: '/home/me',
  path: '/opt/100%/bin:/usr/bin',
  port: 5375,
  tmpdir: '/tmp/a',
};

test('each system has its own service manager', () => {
  expect(managerFor('linux')).toBe(systemd);
  expect(managerFor('darwin')).toBe(launchd);
  expect(() => managerFor('win32')).toThrow('Linux and macOS');
});

test('the systemd unit', () => {
  const unit = systemd.render(settings);
  expect(unit).toBe(`# Managed by acobot install
[Unit]
Description=acobot
[Service]
WorkingDirectory=/home/me
Environment="PATH=/opt/100%%/bin:/usr/bin"
Environment=ACOBOT_PORT=5375
Environment="TMPDIR=/tmp/a"
EnvironmentFile=-${homedir()}/.acobot/env
ExecStart="/opt/node 24/bin/node" "/home/me/main.js"
Restart=always
RestartSec=2
[Install]
WantedBy=default.target
`);
  expect(systemd.managed(unit)).toBe(true);
  expect(systemd.replaceable('ExecStart=/usr/bin/node apps/server/src/main.ts\n')).toBe(true);
  expect(systemd.replaceable('ExecStart=/usr/bin/other\n')).toBe(false);
  expect(systemd.render({ ...settings, tmpdir: undefined })).not.toContain('TMPDIR');
});

test('the launchd plist', () => {
  const plist = launchd.render({ ...settings, path: '/a&b/<bin>:/usr/bin' });
  expect(plist).toContain('<string>/a&amp;b/&lt;bin&gt;:/usr/bin</string>');
  expect(launchd.managed(plist)).toBe(true);
  expect(launchd.replaceable(plist.replace(/<!--.*-->/, ''))).toBe(false);
  expect(launchd.render({ ...settings, tmpdir: undefined })).not.toContain('TMPDIR');
});

test.runIf(process.platform === 'darwin')('macOS reads the launchd plist as it was meant', () => {
  const dir = mkdtempSync(join(TEMP, 'acobot-plist-'));
  onTestFinished(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'acobot.plist');
  writeFileSync(file, launchd.render({ ...settings, path: '/a&b/<bin>:/usr/bin' }));
  const log = join(homedir(), 'Library/Logs/acobot-stable.log');
  expect(JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }))).toEqual({
    Label: 'acobot-stable',
    ProgramArguments: [settings.node, settings.main],
    WorkingDirectory: '/home/me',
    EnvironmentVariables: {
      PATH: '/a&b/<bin>:/usr/bin',
      ACOBOT_PORT: '5375',
      TMPDIR: '/tmp/a',
      ACOBOT_ENV_FILE: join(homedir(), '.acobot/env'),
    },
    RunAtLoad: true,
    KeepAlive: true,
    ThrottleInterval: 2,
    ProcessType: 'Interactive',
    StandardOutPath: log,
    StandardErrorPath: log,
  });
});

test('an install started from a chat is told from one started elsewhere', () => {
  const table = '    1     0\n  500     1\n  510   500\n52000   510\n  600     1\n';
  expect(descends(table, 52000, 500)).toBe(true);
  expect(descends(table, 600, 500)).toBe(false);
  expect(descends(table, 700, 500)).toBe(false);
});

test('the server reads the file ACOBOT_ENV_FILE names, over what it was started with', () => {
  const dir = mkdtempSync(join(TEMP, 'acobot-env-'));
  onTestFinished(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'env');
  writeFileSync(file, '# settings\nACOBOT_PORT=6000\nTOKEN="a b"\n');
  const load = (ACOBOT_ENV_FILE: string) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `await import(${JSON.stringify(new URL('./env.ts', import.meta.url).href)});
           const { ACOBOT_PORT, KEPT, TOKEN, ACOBOT_ENV_FILE } = process.env;
           console.log(JSON.stringify({ ACOBOT_PORT, KEPT, TOKEN, ACOBOT_ENV_FILE }));`,
        ],
        { encoding: 'utf8', env: { ACOBOT_PORT: '5375', KEPT: 'yes', ACOBOT_ENV_FILE } },
      ),
    );
  expect(load(file)).toEqual({ ACOBOT_PORT: '6000', KEPT: 'yes', TOKEN: 'a b' });
  expect(load(join(dir, 'missing'))).toEqual({ ACOBOT_PORT: '5375', KEPT: 'yes' });
});
