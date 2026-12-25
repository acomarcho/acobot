import Database from 'better-sqlite3';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, onTestFinished, test, vi } from 'vite-plus/test';
import { DEFAULT_BOTS, openDb } from './db.ts';

function folder() {
  const dir = mkdtempSync(join(process.env.HOME!, 'acobot-db-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

test('a database file uses the write-ahead log and flushes it only at checkpoints', () => {
  const sqlite = openDb(join(folder(), 'acobot.db')).$client;
  onTestFinished(() => void sqlite.close());
  expect(sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
  expect(sqlite.pragma('synchronous', { simple: true })).toBe(1); // NORMAL
});

test('stopping the server leaves every row in the main database file', async () => {
  const home = folder();
  const file = join(home, 'acobot.db');
  const port = await freePort();
  const child = spawn(process.execPath, [fileURLToPath(new URL('./main.ts', import.meta.url))], {
    // Its own home, and nothing on PATH, so it cannot reach the real data or start a real engine.
    env: { HOME: home, PATH: '', ACOBOT_DB: file, ACOBOT_PORT: String(port), OPENCODE_BIN: '/bin/false' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(child, 'exit');
  onTestFinished(() => void child.kill('SIGKILL'));
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  await vi.waitFor(() => expect(out).toContain('acobot listening'), 15_000);

  for (let i = 0; i < 20; i++) {
    const res = await fetch(`http://127.0.0.1:${port}/api/bots`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `bot ${i}`, prompt: 'Help.' }),
    });
    expect(res.ok).toBe(true);
  }
  expect(existsSync(file + '-wal')).toBe(true);

  child.kill('SIGTERM');
  expect(await exited).toEqual([0, null]);
  expect(existsSync(file + '-wal')).toBe(false);
  const alone = join(home, 'alone.db');
  copyFileSync(file, alone);
  const copy = new Database(alone, { readonly: true });
  onTestFinished(() => void copy.close());
  expect(copy.prepare('select count(*) from bots').pluck().get()).toBe(DEFAULT_BOTS.length + 20);
  expect(copy.pragma('integrity_check', { simple: true })).toBe('ok');
}, 30_000);
