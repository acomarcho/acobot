import Database from 'better-sqlite3';
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { join } from 'node:path';
import { expect, test, vi } from 'vite-plus/test';
import * as claude from './claude.ts';
import { DEFAULT_BOT, loadItems, openDb, saveItem, setSetting, type Db } from './db.ts';
import { bots as botsTable, chats } from './schema.ts';
import { WORK, MODEL, fakeOpencode, closers, boot, browser, until } from './fixtures/harness.ts';

test('start_chat switches from OpenCode to the saved Claude model and keeps access', async ({ onTestFinished }) => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const create = claude.createClaude;
  const send = vi.fn();
  vi.spyOn(claude, 'createClaude').mockImplementationOnce((...args) => ({ ...create(...args), send }));
  vi.spyOn(claude, 'claudeText').mockResolvedValueOnce('Review');
  vi.spyOn(claude, 'discoverClaude').mockResolvedValue({
    commands: [],
    models: ['sonnet', 'haiku'].map((id) => ({ id, name: id, group: 'Claude Code', levels: [], context: 200000 })),
  });
  const fake = fakeOpencode('chat');
  const { post, db } = await boot(fake.oc);
  setSetting(db, 'claudeModel', 'haiku');
  setSetting(db, 'defaultAccess', 'full');
  const { body: parent } = await post('/api/chats', { text: 'hi', model: MODEL, access: 'ask' });
  const choices = await fake.useTool('list_models', { engine: 'claude' }, fake.sessionId());
  expect(choices).toMatchObject({ engine: 'claude', default: 'haiku' });
  const { group } = await fake.useTool('create_group', { name: 'Review' }, fake.sessionId());
  await fake.useTool('move_chat', { group }, fake.sessionId());
  const { chat } = await fake.useTool('start_chat', { text: 'Review', engine: 'claude', group }, fake.sessionId());
  expect(send.mock.calls[0]?.[0]).toMatchObject({
    id: chat,
    groupId: group,
    engine: 'claude',
    model: 'haiku',
    access: 'ask',
    botId: parent.botId,
  });
});

test('start_chat rejects unsupported choices before creating a session', async () => {
  const fake = fakeOpencode('chat');
  const { post } = await boot(fake.oc);
  await post('/api/chats', { text: 'hi', model: MODEL });
  const session = fake.sessionId();
  const start = (args: object) => fake.useTool('start_chat', { text: 'Review', ...args }, session);
  await expect(start({ engine: 'other' })).rejects.toThrow(/engine/i);
  await expect(start({ model: 'haiku' })).rejects.toThrow(/model/i);
  await expect(start({ model: MODEL, reasoning: 'unknown' })).rejects.toThrow(/reasoning/i);
  expect(fake.calls.create).toHaveLength(1);
});

test('a bot starts a chat and gets a reply in its original session and history', async () => {
  const fake = fakeOpencode('chat');
  const { base, post, db } = await boot(fake.oc);
  const b = await browser(base);
  const { body: a } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  await until(() => b.chats.get(a.id)?.status === 'idle');
  const first = fake.sessionId();
  expect(
    fake.calls.instructions.some(({ value }) => value.includes('start_chat') && value.includes('send_message')),
  ).toBe(true);
  const task = 'Check the build and send the result back.';
  await post('/api/settings', { defaultModel: 'opencode/big-pickle' });
  const choices = await fake.useTool('list_models', {}, first);
  expect(choices).toMatchObject({ engine: 'opencode', default: 'opencode/big-pickle' });
  expect(choices.models).toContainEqual(expect.objectContaining({ id: MODEL }));
  expect(choices.models).not.toContainEqual(expect.objectContaining({ id: 'openai/gpt-6-astra-fast' }));
  const made = await fake.useTool('start_chat', { text: task }, first);
  const second = fake.sessionId();
  await until(() => b.chats.has(made.chat));
  expect(b.chats.get(made.chat)).toMatchObject({ botId: a.botId, model: 'opencode/big-pickle', access: 'ask' });
  expect(fake.calls.prompt[1]).toMatchObject({ sessionID: second, text: expect.stringContaining(a.id) });
  expect(fake.calls.prompt[1].text).toContain(task);
  expect(await fake.useTool('list_chats', {}, second)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ chat: a.id }),
      expect.objectContaining({ chat: made.chat, current: true }),
    ]),
  );
  await fake.useTool('send_message', { chat: a.id, text: 'Build passed.' }, second);
  await until(() => b.chats.get(a.id)?.status === 'working');
  const reply = fake.calls.prompt[2];
  expect(reply.sessionID).toBe(first);
  expect(reply.text).toContain(made.chat);
  expect(reply.text).toContain('Build passed.');
  expect(loadItems(db, a.id).at(-1)).toMatchObject({ kind: 'message', text: reply.text });
  await expect(fake.useTool('send_message', { chat: a.id, text: 'self' }, first)).rejects.toThrow(/same chat/);
  await expect(fake.useTool('send_message', { chat: 'gone', text: 'hi' }, first)).rejects.toThrow(/not found/);
  await expect(fake.useTool('start_chat', { text: ' ' }, first)).rejects.toThrow(/text/);
  await expect(fake.useTool('start_chat', { text: 'hi' }, 'unknown')).rejects.toThrow(/chat/i);
  await post(`/api/chats/${a.id}/access`, { access: 'full' });
  await expect(fake.useTool('send_message', { chat: a.id, text: 'run' }, second)).rejects.toThrow(/full access/i);
  expect(fake.calls.prompt).toHaveLength(3);
  expect(await fake.useTool('send_message', { chat: made.chat, text: 'FYI' }, first)).toMatchObject({
    ok: true,
    canReply: false,
  });
});

test('an incoming message leaves an outstanding approval visible even if delivery fails', async () => {
  const fake = fakeOpencode('ask-allow');
  const { base, post, server } = await boot(fake.oc);
  const b = await browser(base);
  const { body: a } = await post('/api/chats', { text: 'make a note', files: [], access: 'ask', model: MODEL });
  await until(() => b.chats.get(a.id)?.status === 'needs');
  const first = fake.sessionId();
  await fake.useTool('start_chat', { text: 'Check this' }, first);
  const reply = () => fake.useTool('send_message', { chat: a.id, text: 'Result' }, fake.sessionId());
  await reply();
  expect(server.runner.chat(a.id)?.status).toBe('needs');
  fake.oc.client.session.prompt = async () => {
    throw new Error('Session unavailable');
  };
  await expect(reply()).rejects.toThrow('Session unavailable');
  expect(server.runner.chat(a.id)?.status).toBe('needs');
});

test('chat tools report a failed delivery to the caller', async () => {
  const fake = fakeOpencode('chat');
  const { post, base } = await boot(fake.oc);
  const b = await browser(base);
  const { body: a } = await post('/api/chats', { text: 'say hi', files: [], model: MODEL });
  await until(() => b.chats.get(a.id)?.status === 'idle');
  const first = fake.sessionId();
  fake.oc.client.session.prompt = async () => {
    throw new Error('Session unavailable');
  };
  await expect(fake.useTool('start_chat', { text: 'Check this' }, first)).rejects.toThrow('Session unavailable');
  await expect(fake.useTool('send_message', { chat: a.id, text: 'Result' }, fake.sessionId())).rejects.toThrow(
    'Session unavailable',
  );
});

test('a bot can search its other chats, commands and their output too, and read around what it found', async () => {
  const fake = fakeOpencode('tool-full');
  const { base, post, db, server } = await boot(fake.oc);
  expect(fake.tools()).toEqual([
    'search_chats',
    'read_chat',
    'save_memory',
    'list_machines',
    'list_chats',
    'list_groups',
    'create_group',
    'rename_group',
    'move_chat',
    'remove_chat_from_group',
    'delete_group',
    'rename_chat',
    'delete_chat',
    'list_models',
    'start_chat',
    'send_message',
    'list_automations',
    'create_automation',
    'edit_automation',
    'delete_automation',
  ]);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'list files', files: [], access: 'full', model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  // The chat that asks, as OpenCode would have made it. Its own words match too, but it is left out.
  db.insert(chats)
    .values({
      id: 'asking',
      botId: DEFAULT_BOT.id,
      sessionId: 'ses_asking',
      title: 'Asking',
      access: 'full',
      status: 'working',
      createdAt: 0,
      updatedAt: 0,
    })
    .run();
  saveItem(db, 'asking', {
    id: 'q',
    at: Date.now(),
    kind: 'message',
    by: 'user',
    text: 'what did ls print, the total?',
  });

  // The answer is only in a command's output.
  const hits = await fake.useTool('search_chats', { query: 'ls total' }, 'ses_asking');
  expect(hits).toHaveLength(1);
  expect(hits[0]).toMatchObject({ chat: chat.id, title: b.chats.get(chat.id)!.title, by: 'tool' });
  expect(hits[0].snippet).toContain('total 8');
  // The card was saved as it started, ran and finished, and only its newest copy is searched.
  const copies = (sql: string) => (db.$client.prepare(sql).get(hits[0].item) as { n: number }).n;
  expect(copies(`SELECT count(*) AS n FROM events WHERE json_extract(item, '$.id') = ?`)).toBeGreaterThan(1);
  expect(
    copies(`SELECT count(*) AS n FROM history JOIN events ON seq = history.rowid WHERE json_extract(item, '$.id') = ?`),
  ).toBe(1);
  // Words are only words: quotes and colons do not break the search.
  expect(await fake.useTool('search_chats', { query: 'cli-proxy "api" 127.0.0.1:8317' })).toEqual([]);
  await expect(fake.useTool('search_chats', { query: '  ' })).rejects.toThrow('Give some words');

  // Reading around the hit: the chat in order, from the user's message to the output.
  const read = await fake.useTool('read_chat', { chat: chat.id, around: hits[0].item });
  expect(read.title).toBe(b.chats.get(chat.id)!.title);
  expect(read.items[0]).toMatchObject({ by: 'user', text: 'list files' });
  expect(read.items.find((i: { item: string }) => i.item === hits[0].item).text).toContain('drwxrwxr-x');
  await expect(fake.useTool('read_chat', { chat: 'nope' })).rejects.toThrow('No chat');
  await expect(fake.useTool('read_chat', { chat: chat.id, around: 'nope' })).rejects.toThrow('No item');

  // Long texts are cut, except the one asked about.
  const long = 'port 8317 '.repeat(200);
  saveItem(db, chat.id, { id: 'long', at: Date.now(), kind: 'message', by: 'bot', text: long });
  const end = await fake.useTool('read_chat', { chat: chat.id, limit: 2 });
  expect(end.items).toHaveLength(2);
  expect(end.items[1]).toMatchObject({ item: 'long', text: `${long.slice(0, 1000)}…` });
  expect((await fake.useTool('read_chat', { chat: chat.id, around: 'long' })).items.at(-1).text).toBe(long);

  // A deleted chat is gone from the search too.
  await post(`/api/chats/${chat.id}/delete`, {});
  expect(await fake.useTool('search_chats', { query: 'ls total' }, 'ses_asking')).toEqual([]);
  // When OpenCode goes, its tools are taken back.
  server.runner.detach();
  expect(fake.toolsClosed()).toBe(true);
});

test('chats from before search came in are searchable, by the newest copy of each item', async () => {
  const dir = mkdtempSync(join(WORK + '-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const before = join(dir, 'drizzle');
  cpSync(fileURLToPath(new URL('../drizzle', import.meta.url)), before, { recursive: true });
  const journal = join(before, 'meta', '_journal.json');
  const all = JSON.parse(readFileSync(journal, 'utf8'));
  writeFileSync(
    journal,
    JSON.stringify({ ...all, entries: all.entries.filter((e: { tag: string }) => e.tag < '0007') }),
  );
  const file = join(dir, 'old.db');
  const old = drizzle(new Database(file));
  migrate(old, { migrationsFolder: before });
  old
    .insert(botsTable)
    .values({ ...DEFAULT_BOT, createdAt: 0 })
    .run();
  // Insert only columns that existed in this old database.
  old.$client
    .prepare(`INSERT INTO chats (id, bot_id, session_id, title, access, status, created_at, updated_at)
    VALUES ('c1', ?, 'ses_old', 'Restart CLIProxyAPI', 'full', 'idle', 0, 0)`)
    .run(DEFAULT_BOT.id);
  // A command card saved as it started and as it finished, like the runner saves them.
  const card = { id: 'call_1', at: 1, kind: 'tool', name: 'shell', state: 'running', detail: '', output: '' } as const;
  saveItem(old as unknown as Db, 'c1', {
    id: 'm1',
    at: 0,
    kind: 'message',
    by: 'user',
    text: 'can u restart cliproxyapi',
  });
  saveItem(old as unknown as Db, 'c1', { ...card, detail: 'ss -ltnp | grep cli-proxy-api', output: 'pending check' });
  saveItem(old as unknown as Db, 'c1', {
    ...card,
    state: 'done',
    detail: 'ss -ltnp | grep cli-proxy-api',
    output: 'LISTEN 0 4096 127.0.0.1:8317',
  });
  old.$client.close();

  const fake = fakeOpencode('chat');
  const { base, server } = await boot(fake.oc, openDb(file));
  expect(server.runner.chat('c1')?.pinnedAt).toBeNull();
  expect(server.runner.chat('c1')?.groupId).toBeNull();
  const res = await fetch(base + '/api/search?q=restart+cli');
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(await res.json()).toMatchObject([{ chatId: 'c1', id: 'm1', at: 0, by: 'user' }]);
  const get = async (path: string) => (await fetch(base + '/api/chats/c1/' + path)).json();
  const brief = { id: 'call_1', state: 'done', hasOutput: true, output: '' };
  expect(await get('items?around=0')).toMatchObject({ items: [{ id: 'm1' }, brief] });
  expect(await get('items?before=1')).toMatchObject({ items: [{ id: 'm1' }] });
  expect(await get('items?after=0')).toMatchObject({ items: [brief] });
  expect(await get('activity')).toMatchObject([brief]);
  expect(await get('tools/call_1')).toEqual({ output: 'LISTEN 0 4096 127.0.0.1:8317', children: [] });
  expect((await fetch(base + '/api/chats/c1/items?before=bad')).status).toBe(400);
  expect((await fetch(base + '/api/chats/c1/tools/m1')).status).toBe(404);
  const [hit] = await fake.useTool('search_chats', { query: 'cli-proxy-api port 8317' });
  expect(hit).toMatchObject({ chat: 'c1', title: 'Restart CLIProxyAPI', item: 'call_1', by: 'tool' });
  expect(hit.snippet).toContain('127.0.0.1:8317');
  // What the card said before it finished is not found any more.
  expect(await fake.useTool('search_chats', { query: 'pending' })).toEqual([]);
});

test('headless waits handle background work, a one-time wake, timeouts, and approval without granting it', async ({
  onTestFinished,
}) => {
  const { commands } = await import('./commands.ts');
  const { base, home, server } = await boot(fakeOpencode('chat').oc);
  cpSync(fileURLToPath(new URL('./fixtures/codex.mjs', import.meta.url)), join(home, 'codex'));
  chmodSync(join(home, 'codex'), 0o700);
  vi.stubEnv('PATH', home + ':' + process.env.PATH);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const tools = commands(base, 'ask', false);
  const run = async (name: string, args: Record<string, unknown>) => tools.find((t) => t.name === name)!.execute(args);
  const { chat } = (await run('start_chat', { engine: 'codex', text: 'delegate' })) as { chat: string };
  expect(await run('wait_chat', { chat })).toMatchObject({ status: 'idle', preview: 'All done' });
  await run('wake_up', { chat, after_seconds: 5, message: 'Check' });
  expect(server.runner.chat(chat)?.status).toBe('background');
  await expect(run('wait_chat', { chat, timeout: 1 })).rejects.toThrow(/timeout/i);
  await run('stop_chat', { chat });
  await run('send_message', { chat, text: 'ask' });
  expect(await run('wait_chat', { chat })).toMatchObject({
    status: 'needs',
    items: expect.arrayContaining([expect.objectContaining({ ask: expect.objectContaining({ state: 'pending' }) })]),
  });
  expect(server.runner.chat(chat)?.status).toBe('needs');
  await expect(run('start_chat', { engine: 'codex', text: 'refuse', access: 'full' })).rejects.toThrow();
}, 15000);
