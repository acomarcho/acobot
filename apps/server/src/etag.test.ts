// Pictures and pages a bot shows, asked for a second time: here, and from a paired machine.
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { DEFAULT_BOT, openDb } from './db.ts';
import { openMachines } from './machines.ts';
import { artifacts, chats } from './schema.ts';
import { startServer } from './server.ts';

const OLD = '<!doctype html><h1>one</h1>';
const NEW = '<!doctype html><h1>two</h1>';

// Two paired servers. A symlink between their sockets takes the place of SSH. `work` has a file and an artifact.
async function pair() {
  const root = mkdtempSync(join(process.env.HOME!, 'acobot-etag-'));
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
    const db = openDb(':memory:');
    const at = (name: string) => join(here.dir, name);
    const server = await startServer(0, {
      db,
      machines,
      home: here.dir,
      uploads: at('uploads'),
      artifacts: at('artifacts'),
      bots: at('bots'),
      models: at('models'),
      push: at('push.json'),
    });
    onTestFinished(server.close);
    return { db, base: `http://127.0.0.1:${server.port}` };
  }
  const vm = await start(a, b);
  const work = await start(b, a);
  const id = randomUUID();
  const chat = { id, botId: DEFAULT_BOT.id, sessionId: id, title: 'Page', access: 'full', status: 'idle' } as const;
  work.db
    .insert(chats)
    .values({ ...chat, createdAt: 1, updatedAt: 1 })
    .run();
  work.db
    .insert(artifacts)
    .values({ id, chatId: id, path: join(b.dir, 'page.html'), title: 'Page', hash: '' })
    .run();
  const write = (html: string) => {
    writeFileSync(join(b.dir, 'page.html'), html);
    writeFileSync(join(b.dir, 'artifacts', `${id}.html`), html);
  };
  return { id, write, here: work.base, paired: `${vm.base}/api/remote/${b.id}` };
}

const get = (url: string, tag?: string) => fetch(url, { headers: tag ? { 'if-none-match': tag } : {} });

test.each(['here', 'paired'] as const)('what a bot shows is sent once until it changes (%s)', async (from) => {
  const { id, write, ...bases } = await pair();
  for (const path of ['/api/shown?path=page.html', `/api/artifacts/${id}`, `/api/artifacts/${id}?pick`]) {
    const url = bases[from] + path;
    write(OLD);
    const first = await get(url);
    const tag = first.headers.get('etag')!;
    expect(first.status).toBe(200);
    expect(await first.text()).toContain('one');

    const again = await get(url, tag);
    expect(again.status).toBe(304);
    expect(again.headers.get('cache-control')).toBe('private, no-cache');
    expect(again.headers.get('content-security-policy')).toMatch(/^sandbox /);
    expect(await again.text()).toBe('');

    write(NEW);
    const changed = await get(url, tag);
    expect(changed.status).toBe(200);
    expect(changed.headers.get('content-security-policy')).toMatch(/^sandbox /);
    expect(changed.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await changed.text()).toContain('two');
  }
  // With `?pick` the same page has more in it.
  const plain = await get(`${bases[from]}/api/artifacts/${id}`);
  expect((await get(`${bases[from]}/api/artifacts/${id}?pick`, plain.headers.get('etag')!)).status).toBe(200);

  const missing = await get(`${bases[from]}/api/shown?path=gone.html`, '*');
  expect(missing.status).toBe(404);
  expect(missing.headers.get('etag')).toBeNull();
});
