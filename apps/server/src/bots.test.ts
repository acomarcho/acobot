import { type Bot } from '@acobot/shared';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import { DEFAULT_BOT, DEFAULT_BOTS, openDb } from './db.ts';
import { bots as botsTable } from './schema.ts';
import { WORK, fakeOpencode, closers, boot } from './fixtures/harness.ts';

test('bots can be added and edited, each needs a name, and the default bots are there from the start', async () => {
  const { base, post, bots } = await boot(fakeOpencode('chat').oc);
  const list = async () => (await (await fetch(base + '/api/bots')).json()) as Bot[];
  // The general agent first: it is the one new chats get when no bot is picked.
  expect(await list()).toEqual(DEFAULT_BOTS.map((b) => ({ ...b, memory: join(bots, b.id, 'memories') })));
  expect((await list()).map((b) => b.name)).toEqual(['general agent', 'coding agent']);
  const { body: coder } = await post('/api/bots', { name: ' Coder ', prompt: 'You write code.' });
  expect(coder).toMatchObject({ name: 'Coder', prompt: 'You write code.', memory: join(bots, coder.id, 'memories') });
  const res = await post(`/api/bots/${coder.id}`, { name: 'Coder', prompt: 'You write tidy code.' });
  expect(res.body.prompt).toBe('You write tidy code.');
  expect((await list()).map((b) => b.name)).toEqual(['general agent', 'coding agent', 'Coder']);
  expect((await post('/api/bots', { name: '  ', prompt: 'x' })).status).toBe(400);
  expect((await post('/api/bots', { name: 'x', prompt: 3 })).status).toBe(400);
  expect((await post('/api/bots/nope', { name: 'x', prompt: 'x' })).status).toBe(404);
});

test('opening the database again keeps changes to a default bot and does not add it twice', async () => {
  const dir = mkdtempSync(join(WORK + '-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'acobot.db');
  const { post } = await boot(fakeOpencode('chat').oc, openDb(file));
  await post('/api/bots/coding-agent', { name: 'coding agent', prompt: 'Mine now.' });

  const { base } = await boot(fakeOpencode('chat').oc, openDb(file));
  const list = (await (await fetch(base + '/api/bots')).json()) as Bot[];
  expect(list.map((b) => [b.name, b.prompt])).toEqual([
    ['general agent', DEFAULT_BOT.prompt],
    ['coding agent', 'Mine now.'],
  ]);
});

test('the default bot from before, named acobot, becomes the general agent, keeping what the user changed', async () => {
  const dir = mkdtempSync(join(WORK + '-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  // The migrations from before the rename only.
  const before = join(dir, 'drizzle');
  cpSync(fileURLToPath(new URL('../drizzle', import.meta.url)), before, { recursive: true });
  const journal = join(before, 'meta', '_journal.json');
  const all = JSON.parse(readFileSync(journal, 'utf8'));
  writeFileSync(
    journal,
    JSON.stringify({ ...all, entries: all.entries.filter((e: { tag: string }) => e.tag < '0003') }),
  );
  // As it was on installs before the rename, with one line added by the user.
  const old = `You are acobot, a helper that lives on the user's own computer and can use all of it through your tools.
${DEFAULT_BOT.prompt.split('\n').slice(2).join('\n')}
Answer in French.`;
  const general = (name: string) => {
    const file = join(dir, `${name}.db`);
    const sqlite = new Database(file);
    migrate(drizzle(sqlite), { migrationsFolder: before });
    sqlite.prepare('INSERT INTO bots (id, name, prompt, created_at) VALUES (?, ?, ?, 0)').run('acobot', name, old);
    sqlite.close();
    return openDb(file).select().from(botsTable).where(eq(botsTable.id, 'acobot')).get()!;
  };

  expect(general('acobot')).toMatchObject({
    name: 'general agent',
    prompt: `${DEFAULT_BOT.prompt}\nAnswer in French.`,
  });
  // A name the user picked stays.
  expect(general('Buddy').name).toBe('Buddy');
});
