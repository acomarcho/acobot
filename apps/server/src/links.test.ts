import { PING, type FileRef, type Item } from '@acobot/shared';
import { eq } from 'drizzle-orm';
import { chmodSync, cpSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { expect, test, vi } from 'vite-plus/test';
import { WebSocket } from 'ws';
import { loadItems } from './db.ts';
import { chats } from './schema.ts';
import { randomUUID } from 'node:crypto';
import { MODEL, DEFAULT_MODEL, closers, linked, browser, until, kinds } from './fixtures/harness.ts';

test('paired agents use the destination memory and reply to the original chat without a browser', async () => {
  const { vm, work } = await linked();
  const { body: source } = await vm.post('/api/chats', { text: 'Check', access: 'ask', model: MODEL });
  const session = vm.engine.sessionId();
  expect(await vm.engine.useTool('list_machines', {}, session)).toEqual([{ id: work.id, host: 'work' }]);
  expect(await vm.engine.useTool('list_models', { machine: 'work' }, session)).toMatchObject({
    engine: 'opencode',
    default: DEFAULT_MODEL,
  });
  expect(await (await fetch(vm.base + '/api/machines/status')).json()).toEqual([
    { id: work.id, host: 'work', online: true },
  ]);
  const { chat } = await vm.engine.useTool('start_chat', { text: 'Inspect remote', machine: 'work' }, session);
  const [owner, id] = chat.split(':');
  expect(owner).toBe(work.id);
  expect(vm.server.runner.chat(id)).toBeUndefined();
  expect(work.server.runner.chat(id)).toMatchObject({ access: 'ask', model: DEFAULT_MODEL });
  expect(work.engine.calls.instructions.some((x) => x.value.includes(work.bots))).toBe(true);
  expect(await vm.engine.useTool('list_chats', { machine: owner }, session)).toContainEqual(
    expect.objectContaining({ chat }),
  );
  const back = `${vm.id}:${source.id}`;
  expect(JSON.stringify(loadItems(work.db, id))).toContain(back);
  await work.engine.useTool('send_message', { chat: back, text: 'Job completed' }, work.engine.sessionId());
  expect(JSON.stringify(loadItems(vm.db, source.id))).toContain(`From acobot chat ${chat}:`);
  await vm.post(`/api/chats/${source.id}/access`, { access: 'full' });
  await expect(
    work.engine.useTool('send_message', { chat: back, text: 'Refuse me' }, work.engine.sessionId()),
  ).rejects.toThrow(/matching access/);
  expect(JSON.stringify(loadItems(vm.db, source.id))).not.toContain('Refuse me');
  await expect(
    vm.engine.useTool('start_chat', { machine: 'unknown', text: 'No local fallback' }, session),
  ).rejects.toThrow(/not linked/);
});

test('a paired Codex chat uses the destination catalog and replies across engines', async ({ onTestFinished }) => {
  const { vm, work } = await linked();
  cpSync(fileURLToPath(new URL('./fixtures/codex.mjs', import.meta.url)), join(work.home, 'codex'));
  chmodSync(join(work.home, 'codex'), 0o700);
  vi.stubEnv('PATH', `${work.home}:${process.env.PATH}`);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const { body: source } = await vm.post('/api/chats', { text: 'Check', access: 'ask', model: MODEL });
  const session = vm.engine.sessionId();
  const target = { machine: 'work', engine: 'codex' };
  expect(await vm.engine.useTool('list_models', target, session)).toMatchObject({
    default: 'astra',
    models: expect.arrayContaining([expect.objectContaining({ speeds: [{ id: 'priority', name: 'Fast' }] })]),
  });
  const { chat } = await vm.engine.useTool(
    'start_chat',
    { ...target, text: 'reply to sender', reasoning: 'ultra', speed: 'priority' },
    session,
  );
  const [owner, id] = chat.split(':');
  expect(owner).toBe(work.id);
  expect(work.server.runner.chat(id)).toMatchObject({
    engine: 'codex',
    access: 'ask',
    reasoning: 'ultra',
    speed: 'priority',
  });
  await vi.waitFor(() =>
    expect(JSON.stringify(loadItems(vm.db, source.id))).toContain(`From acobot chat ${chat}:\\nremote report`),
  );
  expect((await vm.post(`${vm.remote}/api/chats/${id}/reasoning`, { speed: '' })).body.speed).toBe('');
});

test('thread groups: a paired agent controls remote groups without mixing machines or access', async () => {
  const { vm, work } = await linked();
  const { body: local } = await vm.post('/api/chats', { text: 'Local', access: 'ask', model: MODEL });
  const session = vm.engine.sessionId();
  const call = (name: string, args = {}) => vm.engine.useTool(name, { machine: 'work', ...args }, session);
  const here = await vm.engine.useTool('create_group', { name: 'Ideas' }, session);
  const { group } = await call('create_group', { name: 'Ideas' });
  // An older paired UI cannot handle new event types. It should still see ordinary chat updates.
  const legacy = new WebSocket((vm.base + vm.remote).replace('http', 'ws') + '/ws');
  closers.push(() => legacy.close());
  const events: string[] = [];
  legacy.on('message', (data) => events.push(JSON.parse(String(data)).type));
  await until(() => events.includes('hello'));
  // The answer to a page asking for a sign of life comes from this machine, however old the other one is.
  legacy.send(PING);
  await until(() => events.includes('pong'));
  const b = await browser(vm.base + vm.remote);
  const { chat } = await call('start_chat', { text: 'Remote', group });
  const id = chat.split(':')[1];
  await until(() => b.chats.get(id)?.groupId === group);
  expect(b.groups.get(group)).toBe('Ideas');
  expect(await call('list_chats')).toContainEqual(expect.objectContaining({ chat, group }));
  await call('rename_group', { group, name: 'Remote ideas' });
  expect(await call('list_groups')).toMatchObject([{ group, name: 'Remote ideas', chats: [{ chat }] }]);
  await expect(call('move_chat', { group })).rejects.toThrow(/another machine/);
  await expect(call('move_chat', { group, chats: [local.id] })).rejects.toThrow(/same machine/);
  await expect(call('start_chat', { text: 'wrong', group: here.group })).rejects.toThrow(/group not found/i);
  await call('remove_chat_from_group', { chats: [chat] });
  expect(work.server.runner.chat(id)?.groupId).toBeNull();
  await call('move_chat', { group, chats: [chat] });
  const reconnected = await browser(vm.base + vm.remote);
  await until(() => reconnected.groups.get(group) === 'Remote ideas');
  expect(reconnected.chats.get(id)?.groupId).toBe(group);
  await work.server.runner.setAccess(id, 'full');
  await expect(call('delete_group', { group, deleteChats: true })).rejects.toThrow(/matching access/);
  await work.server.runner.setAccess(id, 'ask');
  await call('delete_group', { group, deleteChats: true });
  await until(() => !b.groups.has(group) && !b.chats.has(id));
  await until(() => events.includes('deleted'));
  expect(events).not.toContain('groups');
  expect(vm.server.runner.groups.list()).toMatchObject([{ id: here.group }]);
  expect(vm.server.runner.chat(local.id)).toBeDefined();
});

test('paired agents delete a remote chat only with matching access', async () => {
  const { vm, work } = await linked();
  const b = await browser(vm.base + vm.remote);
  await vm.post('/api/chats', { text: 'Clean up', access: 'ask', model: MODEL });
  const session = vm.engine.sessionId();
  const { chat } = await vm.engine.useTool('start_chat', { text: 'Old remote task', machine: 'work' }, session);
  const [, id] = chat.split(':');
  await until(() => b.chats.get(id)?.status === 'idle');
  const { body: kept } = await vm.post(vm.remote + '/api/chats', { text: 'Keep', access: 'full', model: MODEL });
  const remove = (target: string) => vm.engine.useTool('delete_chat', { chat: target }, session);
  await expect(remove(`${work.id}:${kept.id}`)).rejects.toThrow(/matching access/);
  await expect(remove(`${work.id}:gone`)).rejects.toThrow(/not found/i);
  await expect(remove(`unknown:${id}`)).rejects.toThrow(/not linked/);
  expect(await remove(`work:${id}`)).toEqual({ chat: `${work.id}:${id}`, deleted: true });
  await until(() => !b.chats.has(id));
  expect(work.server.runner.chat(id)).toBeUndefined();
  expect(work.server.runner.chat(kept.id)).toBeDefined();
});

test('paired agents search, read and rename remote chats', async () => {
  const { vm, work } = await linked();
  await vm.post('/api/chats', { text: 'Local zebra', access: 'ask', model: MODEL });
  const session = vm.engine.sessionId();
  const call = (name: string, args = {}) => vm.engine.useTool(name, args, session);
  const { chat } = await call('start_chat', { text: 'Remote walrus', machine: 'work' });
  const [, id] = chat.split(':');

  const hits = await call('search_chats', { query: 'walrus', machine: 'work' });
  expect(hits).toEqual([expect.objectContaining({ chat })]);
  expect(await call('search_chats', { query: 'zebra', machine: 'work' })).toEqual([]);
  expect(await call('search_chats', { query: 'walrus' })).toEqual([]);

  // The same answer as on the machine itself, also around a search result.
  for (const args of [{}, { limit: 1 }, { around: hits[0].item }]) {
    const own = await work.engine.useTool('read_chat', { chat: id, ...args }, work.engine.sessionId());
    expect(await call('read_chat', { chat, ...args })).toEqual(own);
    expect(await call('read_chat', { chat: `work:${id}`, ...args })).toEqual(own);
  }
  await expect(call('read_chat', { chat: `${work.id}:gone` })).rejects.toThrow(/not found/i);
  await expect(call('read_chat', { chat: `unknown:${id}` })).rejects.toThrow(/not linked/);
  await expect(call('search_chats', { query: 'walrus', machine: 'unknown' })).rejects.toThrow(/not linked/);

  expect(await call('rename_chat', { chat: `work:${id}`, title: ' Walrus ' })).toEqual({ chat, title: 'Walrus' });
  expect(work.server.runner.chat(id)?.title).toBe('Walrus');
  await work.server.runner.setAccess(id, 'full');
  await expect(call('rename_chat', { chat, title: 'No' })).rejects.toThrow(/matching access/);
  expect(work.server.runner.chat(id)?.title).toBe('Walrus');
});

test('paired agents manage remote automations only with matching access', async () => {
  const { vm, work } = await linked();
  await vm.post('/api/chats', { text: 'Hi', access: 'ask', model: MODEL });
  const session = vm.engine.sessionId();
  const call = (name: string, args = {}) => vm.engine.useTool(name, { machine: 'work', ...args }, session);
  const job = await call('create_automation', { text: 'Check disk', cron: '0 9 * * *' });
  expect(job).toMatchObject({ name: 'Check disk', model: MODEL, access: 'ask', on: true });
  expect(vm.server.automations.list()).toEqual([]);
  expect(await call('list_automations')).toEqual(work.server.automations.list());
  expect(await call('edit_automation', { id: job.id, on: false })).toMatchObject({ text: 'Check disk', on: false });
  await expect(call('edit_automation', { id: job.id, cron: 'never' })).rejects.toThrow(/cron/);
  await expect(call('edit_automation', { id: 'gone', on: true })).rejects.toThrow(/not found/i);

  // The other machine may lack the calling chat's reasoning level, speed, model or engine.
  vm.db.update(chats).set({ reasoning: 'only-here', speed: 'only-here' }).run();
  const plain = await call('create_automation', { text: 'Plain', cron: '0 9 * * *', on: false });
  expect(plain).toMatchObject({ model: MODEL, reasoning: '', speed: '' });
  vi.spyOn(work.server.runner, 'models').mockResolvedValueOnce({ models: [], default: '', defaultAccess: 'ask' });
  await expect(call('create_automation', { text: 'None', cron: '0 9 * * *' })).rejects.toThrow(/no model to use/);
  vm.db.update(chats).set({ model: 'only/here' }).run();
  const other = await call('create_automation', { text: 'Other', cron: '0 9 * * *', on: false });
  expect(other.model).toBe(DEFAULT_MODEL);

  vm.db.update(chats).set({ access: 'full' }).run();
  await expect(call('edit_automation', { id: job.id, on: true })).rejects.toThrow(/matching access/);
  await expect(call('delete_automation', { id: job.id })).rejects.toThrow(/matching access/);
  expect(work.server.automations.find(job.id)?.on).toBe(false);
  vm.db.update(chats).set({ access: 'ask' }).run();
  expect(await call('delete_automation', { id: job.id })).toEqual({ ok: true });
  expect(work.server.automations.find(job.id)).toBeUndefined();
});

test('paired browser streams, searches and uploads on the owner only and preserves preview isolation', async () => {
  const { vm, work } = await linked();
  const base = vm.base + vm.remote;
  const b = await browser(base);
  const file = (await (
    await fetch(base + '/api/files', { method: 'POST', body: 'sample bytes', headers: { 'x-file-name': 'note.txt' } })
  ).json()) as FileRef;
  expect(await (await fetch(base + '/api/files/' + file.id)).text()).toBe('sample bytes');
  expect((await fetch(vm.base + '/api/files/' + file.id)).status).toBe(404);
  const { body: made } = await vm.post(vm.remote + '/api/chats', {
    text: 'machinefixture',
    files: [file.id],
    model: MODEL,
  });
  await until(() => b.chats.get(made.id)?.status === 'idle');
  await b.open(made.id);
  expect([...b.items.values()]).toContainEqual(expect.objectContaining({ text: 'machinefixture' }));
  expect(await (await fetch(base + '/api/search?q=machinefixture')).json()).toContainEqual(
    expect.objectContaining({ chatId: made.id }),
  );
  expect(await (await fetch(vm.base + '/api/search?q=machinefixture')).json()).toEqual([]);
  const html = join(work.home, 'shown.html');
  writeFileSync(html, '<!doctype html><p>Machine preview</p>');
  const shown = await fetch(base + '/api/shown?path=' + encodeURIComponent(html));
  expect(shown.headers.get('content-security-policy')).toContain('sandbox');
  expect(await shown.text()).toContain('Machine preview');
  expect(vm.server.runner.chat(made.id)).toBeUndefined();
});

test('an artifact on a paired machine opens, takes comments and updates through the link', async () => {
  const { vm, work } = await linked();
  const b = await browser(vm.base + vm.remote);
  const { body: chat } = await vm.post(vm.remote + '/api/chats', { text: 'Make a page', model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  await b.open(chat.id);

  // The OpenCode turn that makes the page, then the one that changes it.
  const file = join(work.home, 'report.html');
  const sessionID = work.engine.sessionId();
  const turn = (page: string, text: string) => {
    const at = { sessionID, assistantMessageID: 'msg_' + randomUUID(), ordinal: 0 };
    work.engine.emit({ type: 'session.execution.started', data: { sessionID } });
    writeFileSync(file, page);
    work.engine.emit({ type: 'session.text.started', data: at });
    work.engine.emit({ type: 'session.text.ended', data: { ...at, text } });
    work.engine.emit({ type: 'session.execution.succeeded', data: { sessionID } });
  };
  turn('<!doctype html><p>Up 4%</p>', `![Report](${file})`);
  await until(() => b.artifacts.size === 1);
  const [{ id }] = b.artifacts.values();
  const at = `${vm.remote}/api/artifacts/${id}`;
  expect(await (await fetch(`${vm.base}${at}?pick`)).text()).toContain('Up 4%');
  expect((await fetch(`${vm.base}/api/artifacts/${id}`)).status).toBe(404);

  const comment = { text: 'Say 5%', tag: 'p', selector: 'p', html: '<p>Up 4%</p>', near: '' };
  for (const text of ['Say 5%', 'Oops'])
    expect((await vm.post(at + '/comments', { ...comment, text })).status).toBe(200);
  await until(() => b.artifacts.get(id)?.comments.length === 2);
  await vm.post(`${at}/comments/${b.artifacts.get(id)!.comments[1].id}/delete`, {});
  expect((await vm.post(at + '/send', {})).status).toBe(200);
  await until(() => work.engine.calls.prompt.length === 2);
  expect(JSON.stringify(work.engine.calls.prompt[1])).toContain('1. Say 5%');
  expect(vm.engine.calls.prompt).toBeUndefined();

  turn('<!doctype html><p>Up 5%</p>', 'Done.');
  await until(() => b.artifacts.get(id)?.version === 2);
  expect(b.artifacts.get(id)!.comments).toEqual([]);
  expect(await (await fetch(vm.base + at)).text()).toContain('Up 5%');

  // With only a job running a send starts a turn, and a second click does not send it again.
  work.db.update(chats).set({ status: 'background' }).where(eq(chats.id, chat.id)).run();
  await vm.post(at + '/comments', comment);
  const clicks = [await vm.post(at + '/send', {}), await vm.post(at + '/send', {})];
  expect(clicks.map((c) => c.status)).toEqual([200, 409]);
});

test('paired browser approvals resume only the owner and opening a finished chat clears its unread flag', async () => {
  const { vm, work } = await linked('ask-allow');
  const b = await browser(vm.base + vm.remote);
  const { body: chat } = await vm.post(vm.remote + '/api/chats', {
    text: 'make a note',
    files: [],
    access: 'ask',
    model: MODEL,
  });
  await until(() => b.chats.get(chat.id)?.status === 'needs');
  expect(b.chats.get(chat.id)?.unread).toBe(true);
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.unread === false);
  const card = [...b.items.values()].find((i) => i.kind === 'tool' && i.ask) as Extract<Item, { kind: 'tool' }>;
  expect(card.ask?.state).toBe('pending');
  await vm.post(`${vm.remote}/api/chats/${chat.id}/asks/${card.ask!.requestId}`, { decision: 'once' });
  expect(work.engine.calls.reply[0]).toEqual({
    sessionID: work.engine.sessionId(),
    requestID: card.ask!.requestId,
    decision: 'once',
  });
  expect(vm.engine.calls.reply).toBeUndefined();
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect((b.items.get(card.id) as typeof card).ask?.state).toBe('once');
  // It was on screen when it finished.
  expect(b.chats.get(chat.id)?.unread).toBe(false);
});

test('paired browser stop interrupts only the target session and streams the result', async () => {
  const { vm, work } = await linked('interrupt');
  const b = await browser(vm.base + vm.remote);
  const { body: chat } = await vm.post(vm.remote + '/api/chats', {
    text: 'sleep',
    files: [],
    access: 'full',
    model: MODEL,
  });
  await b.open(chat.id);
  await until(() => [...b.items.values()].some((i) => i.kind === 'tool'));
  await vm.post(`${vm.remote}/api/chats/${chat.id}/stop`, {});
  expect(work.engine.calls.interrupt[0]).toEqual({ sessionID: work.engine.sessionId() });
  expect(vm.engine.calls.interrupt).toBeUndefined();
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect(kinds(b.items).at(-1)).toBe('notice');
});

test('machine links reject administration, indirect access, browser sender forgery and use after disconnect', async () => {
  const { vm, work } = await linked();
  for (const path of ['/api/providers', '/api/machines', '/api/remote/' + vm.id + '/api/chats', '/peer/chats']) {
    expect((await fetch(vm.base + vm.remote + path)).status).toBe(403);
  }
  expect((await vm.post('/peer/message', {})).status).toBe(403);
  expect((await vm.post('/api/machines/accept', {})).status).toBe(403);
  // ssh would read this name as an option.
  expect(await vm.post('/api/machines/pair', { host: '-oStrictHostKeyChecking=no' })).toMatchObject({
    status: 502,
    body: { error: expect.stringContaining('Enter an SSH host alias.') },
  });
  expect((await vm.post(`/api/machines/${work.id}/disconnect`, {})).body).toEqual([]);
  expect((await fetch(vm.base + vm.remote + '/api/health')).ok).toBe(false);
  expect((await fetch(work.base + work.remote + '/api/health')).ok).toBe(false);
});
