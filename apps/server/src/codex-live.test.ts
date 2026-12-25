import type { ServerEvent, Tool } from '@acobot/shared';
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vite-plus/test';
import { WebSocket } from 'ws';
import { openDb } from './db.ts';
import { startServer } from './server.ts';

// A real server and socket. Only `codex app-server` is replaced.
test('a running command sends its last 1 KB, one usage report sends one chat, and the finished card has it all', async () => {
  const home = mkdtempSync(join(process.env.HOME!, 'acobot-codex-live-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  copyFileSync(new URL('./fixtures/codex.mjs', import.meta.url), join(home, 'codex'));
  chmodSync(join(home, 'codex'), 0o700);
  vi.stubEnv('PATH', home + ':' + process.env.PATH);
  onTestFinished(() => void vi.unstubAllEnvs());
  const dirs = { uploads: home, artifacts: home, models: home, bots: home, push: join(home, 'push.json') };
  const server = await startServer(0, { db: openDb(':memory:'), home, ...dirs });
  onTestFinished(server.close);
  const base = `http://127.0.0.1:${server.port}`;
  const post = async (path: string, body: unknown) =>
    (await fetch(`${base}/api/${path}`, { method: 'POST', body: JSON.stringify(body) })).json() as any;
  const { id } = await post('chats', { engine: 'codex', text: 'hi' });
  const idle = () => vi.waitFor(() => expect(server.runner.chat(id)?.status).toBe('idle'), { timeout: 3000 });
  await idle();

  const events: ServerEvent[] = [];
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
  onTestFinished(() => ws.close());
  ws.on('message', (raw) => events.push(JSON.parse(String(raw))));
  await new Promise((done) => ws.once('open', done));
  ws.send(JSON.stringify({ type: 'open', chatId: id }));
  await vi.waitFor(() => expect(events.some((e) => e.type === 'items')).toBe(true));
  await post(`chats/${id}/messages`, { text: 'long output' });
  const cards = () =>
    events.flatMap((e, at) =>
      e.type === 'item' && e.item.kind === 'tool' && e.item.name === 'shell' ? [{ at, card: e.item as Tool }] : [],
    );
  await vi.waitFor(() => expect(cards().at(-1)?.card.state).toBe('done'), { timeout: 3000 });
  await idle();

  const full = Array.from({ length: 200 }, (_, n) => `test ${n + 1} passed\n`).join('');
  const live = cards().filter(({ card }) => card.state === 'running' && card.output);
  expect(live).toHaveLength(200);
  expect(Math.max(...live.map(({ card }) => card.output.length))).toBe(1024);
  expect(live.at(-1)!.card).toMatchObject({ output: full.slice(-1024), progress: 'test 200 passed' });
  // With this set, an opened card waits for output that is not stored yet.
  expect(live.some(({ card }) => card.hasOutput)).toBe(false);

  const chats = events.slice(live[0].at, live.at(-1)!.at).filter((e) => e.type === 'chat');
  expect(chats).toMatchObject([{ chat: { contextUsed: 4200, contextWindow: 200000 } }]);

  const done = cards().at(-1)!.card;
  expect(done).toMatchObject({ hasOutput: true, output: '' });
  const details = await (await fetch(`${base}/api/chats/${id}/tools/${done.id}`)).json();
  expect(details).toMatchObject({ output: full });
});
