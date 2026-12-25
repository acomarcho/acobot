import { PING, PONG } from '@acobot/shared';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import { openDb } from './db.ts';
import { WebSocket, WebSocketServer } from 'ws';
import { dropSilent, startServer } from './server.ts';
import { MODEL, WORK, boot, closers, fakeOpencode, until } from './fixtures/harness.ts';

test('the built app is checked with the server on each open, except build-named files in assets/', async () => {
  const web = mkdtempSync(join(WORK + '-web-'));
  closers.push(() => rmSync(web, { recursive: true, force: true }));
  mkdirSync(join(web, 'assets'));
  writeFileSync(join(web, 'index.html'), '<!doctype html>');
  writeFileSync(join(web, 'manifest.webmanifest'), '{}');
  writeFileSync(join(web, 'assets', 'index-abc123.js'), '');
  const server = await startServer(0, {
    db: openDb(':memory:'),
    home: web,
    uploads: web,
    artifacts: web,
    bots: web,
    models: web,
    push: join(web, 'push.json'),
    web,
  });
  closers.push(server.close);
  const cache = async (path: string) => {
    const res = await fetch(`http://127.0.0.1:${server.port}${path}`);
    expect(res.status).toBe(200);
    return res.headers.get('cache-control');
  };
  expect(await cache('/')).toBe('no-cache');
  expect(await cache('/chat/some-id')).toBe('no-cache');
  expect(await cache('/manifest.webmanifest')).toBe('no-cache');
  expect(await cache('/assets/index-abc123.js')).toBeNull();
});

test('a page from another site cannot drive the server', async () => {
  const { base } = await boot(fakeOpencode('chat').oc);
  const res = await fetch(base + '/api/chats', {
    method: 'POST',
    body: '{}',
    headers: { origin: 'https://evil.example' },
  });
  expect(res.status).toBe(403);
});

test('a message for a chat that does not exist is refused and the server keeps running', async () => {
  const { post } = await boot(fakeOpencode('chat').oc);
  expect((await post('/api/chats/nope/messages', { text: 'x', files: [] })).status).toBe(404);
  await new Promise((r) => setTimeout(r, 50));
  expect((await post('/api/chats', { text: 'still here', files: [], access: 'ask', model: MODEL })).status).toBe(200);
});

test('a page reaching the server under some other name is refused, even with a matching origin', async () => {
  const { base } = await boot(fakeOpencode('chat').oc);
  const headers = { 'x-forwarded-host': 'evil.example:5374', origin: 'http://evil.example:5374' };
  expect((await fetch(base + '/api/chats', { method: 'POST', body: '{}', headers })).status).toBe(403);
  const tailscale = { 'x-forwarded-host': 'box.tail123.ts.net', origin: 'https://box.tail123.ts.net' };
  expect((await fetch(base + '/api/health', { headers: tailscale })).status).toBe(200);
});

test('a page can ask for a sign of life, and one that gives none is let go', async () => {
  const { base } = await boot(fakeOpencode('chat').oc);
  const page = new WebSocket(base.replace('http', 'ws') + '/ws?ping=1');
  closers.push(() => page.close());
  const heard: string[] = [];
  page.on('message', (data) => heard.push(String(data)));
  await until(() => heard.length === 2);
  expect(heard[0]).toBe(PONG);
  page.send(PING);
  await until(() => heard.length === 3);
  expect(heard[2]).toBe(PONG);

  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => server.once('listening', resolve));
  const pulse = dropSilent(server, 50);
  closers.push(() => (clearInterval(pulse), server.close()));
  const { port } = server.address() as { port: number };
  const connect = (autoPong: boolean) => new WebSocket(`ws://127.0.0.1:${port}`, { autoPong });
  const [here, gone] = [connect(true), connect(false)];
  closers.push(() => here.close());
  await new Promise((resolve) => gone.once('close', resolve));
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(here.readyState).toBe(WebSocket.OPEN);
  expect(server.clients.size).toBe(1);
});
