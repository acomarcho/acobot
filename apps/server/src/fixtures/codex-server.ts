import { expect, vi, onTestFinished } from 'vite-plus/test';
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.ts';
import { openDb, loadItems } from '../db.ts';
import { pendingItems } from '../pages.ts';

// Use the HTTP routes and real child transport. Only replace `codex app-server`.
export function codexServer() {
  const home = mkdtempSync(join(tmpdir(), 'acobot-codex-'));
  copyFileSync(new URL('./codex.mjs', import.meta.url), join(home, 'codex'));
  chmodSync(join(home, 'codex'), 0o700);
  vi.stubEnv('PATH', home + ':' + process.env.PATH);
  const db = openDb(':memory:');
  const deps = { db, home, uploads: home, artifacts: home, models: home, bots: home, push: join(home, 'push.json') };
  let server = createApp(deps);
  onTestFinished(() => {
    server.runner.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const call = async (path: string, body?: unknown, status = 200) => {
    const response = await server.app.request('http://localhost/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { host: 'localhost' },
      body: JSON.stringify(body),
    });
    const result = (await response.json()) as any;
    expect(response.status, JSON.stringify(result)).toBe(status);
    return result;
  };
  const start = async (text: string) =>
    (await call('chats', { engine: 'codex', text, reasoning: 'ultra', speed: 'priority' })).id;
  const wait = (id: string, status = 'idle') =>
    vi.waitFor(() => expect(server.runner.chat(id)?.status).toBe(status), { timeout: 3000 });
  return {
    home,
    call,
    start,
    wait,
    items: (id: string) => loadItems(db, id),
    pending: (id: string) => pendingItems(db, id),
    chat: (id: string) => server.runner.chat(id),
    restart: () => {
      server.runner.close();
      server = createApp(deps);
    },
  };
}
