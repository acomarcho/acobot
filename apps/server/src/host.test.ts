import { WS_PATH } from '@acobot/shared';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { WebSocket } from 'ws';
import { openDb } from './db.ts';
import { startServer } from './server.ts';

async function boot() {
  const work = join(homedir(), 'acobot-work', 'test');
  mkdirSync(work, { recursive: true });
  const dir = mkdtempSync(join(work, 'host-'));
  const db = openDb(':memory:');
  const server = await startServer(0, {
    db,
    home: dir,
    uploads: join(dir, 'uploads'),
    artifacts: join(dir, 'artifacts'),
    bots: join(dir, 'bots'),
    models: join(dir, 'models'),
    push: join(dir, 'push.json'),
  });
  onTestFinished(() => {
    server.close();
    db.$client.close();
    rmSync(dir, { recursive: true });
  });
  return server.port;
}

// fetch cannot choose its Host, so this goes through node:http.
const status = (port: number, path: string, headers: Record<string, string>, method = 'GET') =>
  new Promise<number>((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      res.destroy();
      resolve(res.statusCode!);
    })
      .on('error', reject)
      .end();
  });

const socket = (port: number, headers: Record<string, string>) =>
  new Promise<string>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${WS_PATH}`, { headers });
    ws.once('open', () => (ws.close(), resolve('open')));
    ws.once('error', (err) => resolve(err.message));
  });

const FOREIGN: Record<string, string>[] = [
  { host: 'evil.example:5375' },
  { host: 'evil.example:5375', 'x-forwarded-host': 'localhost' },
  { host: '127.0.0.1:5375', 'x-forwarded-host': 'evil.example' },
];

test.each(FOREIGN)('a request under a foreign address is refused everywhere: %o', async (headers) => {
  const port = await boot();
  for (const path of ['/', '/api/health', '/api/chats', '/api/shown'])
    expect(await status(port, path, headers), path).toBe(403);
  expect(await status(port, '/mcp', headers, 'POST')).toBe(403);
  expect(await socket(port, headers)).toContain('403');
});

const OURS: [string, Record<string, string>][] = [
  ['this machine', { host: '127.0.0.1:5375' }],
  ['localhost', { host: 'localhost:5375', origin: 'http://localhost:5375' }],
  ['the dev server', { host: '127.0.0.1:5373', 'x-forwarded-host': '127.0.0.1:5373', origin: 'http://127.0.0.1:5373' }],
  [
    'Tailscale',
    { host: 'box.tail1.ts.net', 'x-forwarded-host': 'box.tail1.ts.net', origin: 'https://box.tail1.ts.net' },
  ],
  [
    'a proxy that calls the server by its local address',
    { host: '127.0.0.1:5375', 'x-forwarded-host': 'box.tail1.ts.net', origin: 'https://box.tail1.ts.net' },
  ],
];

test.each(OURS)('a page from %s is let in', async (_, headers) => {
  const port = await boot();
  expect(await status(port, '/api/health', headers)).toBe(200);
  expect(await socket(port, headers)).toBe('open');
});
