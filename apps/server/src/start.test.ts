import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vite-plus/test';
import { openDb } from './db.ts';
import { startOpencode } from './opencode.ts';
import { chats } from './schema.ts';
import { startServer } from './server.ts';

function folder() {
  const work = join(homedir(), 'acobot-work', 'test');
  mkdirSync(work, { recursive: true });
  const dir = mkdtempSync(join(work, 'start-'));
  onTestFinished(() => rmSync(dir, { recursive: true }));
  return dir;
}

test('a second copy that finds the port taken leaves the chats of the running one alone', async () => {
  const running = createServer().listen(0, '127.0.0.1');
  onTestFinished(() => void running.close());
  await new Promise((resolve) => running.once('listening', resolve));
  const dir = folder();
  const db = openDb(':memory:');
  onTestFinished(() => void db.$client.close());
  const busy = { id: 'a', botId: 'acobot', title: 'Busy', sessionId: 'a', access: 'ask', createdAt: 0, updatedAt: 0 };
  db.insert(chats)
    .values({ ...busy, engine: 'codex', status: 'working' } as typeof chats.$inferInsert)
    .run();
  const places = Object.fromEntries(['uploads', 'artifacts', 'bots', 'models', 'push'].map((k) => [k, join(dir, k)]));
  await expect(
    startServer((running.address() as AddressInfo).port, { db, home: dir, ...places } as Parameters<
      typeof startServer
    >[1]),
  ).rejects.toThrow('EADDRINUSE');
  expect(db.select().from(chats).all()).toMatchObject([{ id: 'a', status: 'working' }]);
});

test('an OpenCode that starts but does not answer is stopped again', async () => {
  const dir = folder();
  const bin = join(dir, 'opencode');
  // Says it is ready on a port nobody listens on, and keeps running.
  writeFileSync(
    bin,
    `#!/bin/sh\necho $$ > '${dir}/pid'\necho 'opencode server listening on http://127.0.0.1:1'\nexec sleep 60\n`,
  );
  chmodSync(bin, 0o755);
  await expect(startOpencode(bin, dir)).rejects.toThrow();
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
  const running = () => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  onTestFinished(() => {
    if (running()) process.kill(pid);
  });
  await vi.waitFor(() => expect(running()).toBe(false));
});
