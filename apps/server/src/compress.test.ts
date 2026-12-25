// What really goes over the wire to a browser, read frame by frame below the ws library.
import { PING, type ServerEvent } from '@acobot/shared';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vite-plus/test';
import { WebSocket } from 'ws';
import { DEFAULT_BOT, openDb, saveItem } from './db.ts';
import { openMachines } from './machines.ts';
import { chats } from './schema.ts';
import { startServer } from './server.ts';

const TEXT = Array.from({ length: 2000 }, (_, i) => `Line ${i}: checked ${(i * 7919) % 1000} files.`).join('\n');

// Two paired machines, with a symlink in place of SSH. The second one has a long chat and a short one.
async function boot() {
  const root = mkdtempSync(join(process.env.HOME!, 'acobot-compress-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const a = { host: 'vm', id: randomUUID(), dir: join(root, 'a') };
  const b = { host: 'work', id: randomUUID(), dir: join(root, 'b') };
  async function start(here: typeof a, there: typeof a) {
    mkdirSync(here.dir);
    writeFileSync(join(here.dir, 'machines.json'), JSON.stringify({ id: here.id, peers: [there] }));
    const machines = openMachines(here.dir, 5375, (_, local, remote, signal) => {
      symlinkSync(remote, local);
      signal.addEventListener('abort', () => rmSync(local, { force: true }));
    });
    const home = join(here.dir, 'home');
    const db = openDb(':memory:');
    const server = await startServer(0, {
      db,
      home,
      uploads: join(home, 'uploads'),
      artifacts: join(home, 'artifacts'),
      bots: join(home, 'bots'),
      models: join(home, 'models'),
      push: join(home, 'push.json'),
      machines,
    });
    onTestFinished(server.close);
    return { db, url: `ws://127.0.0.1:${server.port}` };
  }
  const vm = await start(a, b);
  const work = await start(b, a);
  for (const [id, text] of [
    ['long', TEXT],
    ['short', 'Hi'],
  ]) {
    const row = { id, botId: DEFAULT_BOT.id, sessionId: id, title: id, preview: '', access: 'ask' as const };
    work.db
      .insert(chats)
      .values({ ...row, status: 'idle', createdAt: 1, updatedAt: 1 })
      .run();
    saveItem(work.db, id, { id: id + '-1', at: 1, kind: 'message', by: 'bot', text } as never);
  }
  return { direct: `${work.url}/ws`, paired: `${vm.url}/api/remote/${b.id}/ws` };
}

// The first byte of a frame says whether it is compressed.
function framesOf(bytes: Buffer) {
  const frames: { compressed: boolean; size: number }[] = [];
  for (let at = 0; at + 1 < bytes.length;) {
    const short = bytes[at + 1] & 127;
    const head = short === 126 ? 4 : short === 127 ? 10 : 2;
    const size =
      short === 126 ? bytes.readUInt16BE(at + 2) : short === 127 ? Number(bytes.readBigUInt64BE(at + 2)) : short;
    frames.push({ compressed: (bytes[at] & 0x40) > 0, size });
    at += head + size;
  }
  return frames;
}

test.each([
  { way: 'direct', able: true },
  { way: 'direct', able: false },
  { way: 'paired', able: true },
  { way: 'paired', able: false },
] as const)('large messages are compressed and stay in order: $way, able: $able', async ({ way, able }) => {
  const url = (await boot())[way];
  const ws = new WebSocket(`${url}?groups=1&artifacts=1`, { perMessageDeflate: able });
  onTestFinished(() => ws.terminate());
  const wire: Buffer[] = [];
  ws.on('upgrade', ({ socket }: IncomingMessage) => {
    // Listening any earlier would take the first message away from ws.
    ws.on('open', () => socket.on('data', (data: Buffer) => wire.push(data)));
  });
  const got: { event: ServerEvent; size: number }[] = [];
  ws.on('message', (raw) => {
    const text = String(raw);
    got.push({ event: JSON.parse(text), size: Buffer.byteLength(text) });
  });
  await vi.waitFor(() => expect(got).toHaveLength(1));
  // The pong and the short chat are ready while the long one is still being compressed.
  ws.send(JSON.stringify({ type: 'open', chatId: 'long' }));
  if (way === 'direct') ws.send(PING);
  ws.send(JSON.stringify({ type: 'open', chatId: 'short' }));
  const answers = ['hello', 'artifacts', 'items', ...(way === 'direct' ? ['pong'] : []), 'artifacts', 'items'];
  await vi.waitFor(() => expect(got).toHaveLength(answers.length));

  expect(got.map(({ event }) => event.type)).toEqual(answers);
  expect(got[2].event).toMatchObject({ chatId: 'long', items: [{ text: TEXT }] });
  expect(got.at(-1)!.event).toMatchObject({ chatId: 'short', items: [{ text: 'Hi' }] });
  const frames = framesOf(Buffer.concat(wire));
  expect(frames.map((f) => f.compressed)).toEqual(answers.map((_, i) => able && i === 2));
  if (able) expect(frames[2].size).toBeLessThan(got[2].size / 2);
  frames.forEach((f, i) => f.compressed || expect(f.size).toBe(got[i].size));
});
