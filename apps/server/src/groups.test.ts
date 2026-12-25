import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vite-plus/test';
import { loadItems, openDb } from './db.ts';
import { WORK, MODEL, fakeOpencode, closers, boot, linked, browser, until } from './fixtures/harness.ts';

test('thread groups: a coordinator starts ten explorations, extracts one and deletes itself last after restart', async () => {
  const fake = fakeOpencode('chat');
  const dir = mkdtempSync(WORK + '-');
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'groups.db');
  const one = await boot(fake.oc, openDb(file));
  const { body: other } = await one.post('/api/chats', { text: 'Unrelated', model: MODEL });
  await until(() => one.server.runner.chat(other.id)?.status === 'idle');
  const { body: me } = await one.post('/api/chats', { text: 'Coordinator', model: MODEL });
  const session = fake.sessionId();
  const call = (tool: string, args = {}) => fake.useTool(tool, args, session);
  const { group } = await call('create_group', { name: 'Cortex' });
  await call('move_chat', { group });
  const paths = await Promise.all(
    Array.from({ length: 10 }, (_, i) => call('start_chat', { text: `Path ${i}`, group })),
  );
  expect((await call('list_groups'))[0].chats).toHaveLength(11);
  expect(await call('list_chats')).toContainEqual(expect.objectContaining({ chat: me.id, current: true, group }));
  await call('remove_chat_from_group', { chats: [paths[2].chat] });
  await call('rename_group', { group, name: 'Remaining paths' });
  one.server.close();
  const two = await boot(fake.oc, openDb(file));
  const b = await browser(two.base);
  await until(() => b.chats.size === 12);
  expect(b.groups.get(group)).toBe('Remaining paths');
  expect([...b.chats.values()].filter((chat) => chat.groupId === group)).toHaveLength(10);
  await call('delete_group', { group, deleteChats: true });
  await until(() => b.chats.size === 2 && !b.groups.has(group));
  expect([...b.chats.keys()].sort()).toEqual([other.id, paths[2].chat].sort());
  expect(fake.calls.remove).toHaveLength(10);
  expect(fake.calls.remove.at(-1)).toEqual({ sessionID: session });
  expect(loadItems(two.db, paths[2].chat)[0]).toMatchObject({ text: expect.stringContaining('Path 2') });
});

test('thread groups: live bulk transfers, invalid targets, and ungrouping preserve work and pins', async () => {
  const fake = fakeOpencode('chat');
  const { base, post, server } = await boot(fake.oc);
  const b = await browser(base);
  const { body: first } = await post('/api/chats', { text: 'Plan', model: MODEL });
  const session = fake.sessionId();
  const call = (tool: string, args = {}) => fake.useTool(tool, args, session);
  await until(() => b.chats.get(first.id)?.status === 'idle');
  const { group } = await call('create_group', { name: 'Ideas' });
  const target = await call('create_group', { name: 'To try' });
  await expect(call('create_group', { name: '  ' })).rejects.toThrow();
  await expect(call('start_chat', { text: 'No', group: 'missing' })).rejects.toThrow(/group not found/i);
  expect(fake.calls.create).toHaveLength(1);
  const { chat } = await call('start_chat', { text: 'Try', group });
  const pinned = server.runner.pin(chat, true)!;
  expect(pinned.status).toBe('working');
  await expect(call('move_chat', { group, chats: [first.id, 'missing'] })).rejects.toThrow(/chat not found/i);
  expect(server.runner.chat(first.id)?.groupId).toBeNull();
  const both = [first.id, chat];
  await call('move_chat', { group: target.group, chats: both });
  await until(() => both.every((id) => b.chats.get(id)?.groupId === target.group));
  expect(b.groups.get(group)).toBe('Ideas');
  await call('remove_chat_from_group', { chats: both });
  await Promise.all(both.map((id) => call('move_chat', { group, chats: [id] })));
  await call('delete_group', { group });
  await until(() => !b.groups.has(group) && b.chats.get(chat)?.groupId === null);
  expect(b.chats.get(chat)).toEqual({ ...pinned, groupId: null });
  expect(fake.calls.remove).toBeUndefined();
  await expect(call('delete_group', { group })).rejects.toThrow(/group not found/i);
  await call('move_chat', { group: target.group, chats: [chat] });
  await call('delete_chat', { chat });
  expect(await call('list_groups')).toEqual([{ ...target, chats: [] }]);
});

test('thread groups: validate all permissions before deleting and freeze membership while stopping agents', async () => {
  const fake = fakeOpencode('chat');
  const { post, server } = await boot(fake.oc);
  const { body: ask } = await post('/api/chats', { text: 'Ask', model: MODEL, access: 'ask' });
  const session = fake.sessionId();
  const { group } = await fake.useTool('create_group', { name: 'Both' }, session);
  const { body: full } = await post('/api/chats', { text: 'Full', model: MODEL, access: 'full' });
  const admin = fake.sessionId();
  const move = { group, chats: [ask.id, full.id] };
  await expect(fake.useTool('move_chat', move, session)).rejects.toThrow(/full access/);
  expect(server.runner.chat(ask.id)?.groupId).toBeNull();
  await fake.useTool('move_chat', move, admin);
  const remove = (id: string) => fake.useTool('delete_group', { group, deleteChats: true }, id);
  await expect(remove(session)).rejects.toThrow(/full access/);
  expect(fake.calls.remove).toBeUndefined();
  let release!: () => void;
  const stop = new Promise<void>((resolve) => (release = resolve));
  const original = fake.oc.client.session.remove;
  vi.spyOn(fake.oc.client.session, 'remove').mockImplementationOnce(async (args) => {
    await stop;
    return original(args);
  });
  const deleting = remove(admin);
  await expect(fake.useTool('delete_chat', { chat: ask.id }, admin)).rejects.toThrow(/in progress/);
  await expect(fake.useTool('send_message', { chat: ask.id, text: 'Again' }, admin)).rejects.toThrow(/in progress/);
  expect((await post(`/api/chats/${full.id}/messages`, { text: 'Resume' })).status).not.toBe(200);
  expect((await post(`/api/chats/${full.id}/delete`, {})).status).not.toBe(200);
  await expect(fake.useTool('remove_chat_from_group', {}, session)).rejects.toThrow(/in progress/);
  await expect(fake.useTool('start_chat', { text: 'late', group }, admin)).rejects.toThrow(/in progress/);
  await expect(server.runner.setAccess(ask.id, 'full')).rejects.toThrow(/in progress/);
  await expect(remove(admin)).rejects.toThrow(/in progress/);
  release();
  await deleting;
  expect(server.runner.chat(ask.id)).toBeUndefined();
  expect(server.runner.chat(full.id)).toBeUndefined();
});

test('thread groups: wait for access changes and keep the remaining group on engine failure', async () => {
  const fake = fakeOpencode('chat');
  const { post, server } = await boot(fake.oc);
  const { body: me } = await post('/api/chats', { text: 'Coordinator', model: MODEL });
  const session = fake.sessionId();
  const call = (tool: string, args = {}) => fake.useTool(tool, args, session);
  const { group } = await call('create_group', { name: 'Plans' });
  await call('move_chat', { group });
  const { chat } = await call('start_chat', { text: 'Worker', group });
  const remove = () => call('delete_group', { group, deleteChats: true });
  const changing = server.runner.setAccess(chat, 'full');
  await expect(remove()).rejects.toThrow(/in progress/);
  await changing;
  await expect(remove()).rejects.toThrow(/full access/);
  await server.runner.setAccess(chat, 'ask');
  vi.spyOn(fake.oc.client.session, 'remove').mockRejectedValueOnce(new Error('Connection reset'));
  await expect(remove()).rejects.toThrow(/Connection reset/);
  expect(server.runner.chat(chat)?.groupId).toBe(group);
  expect(server.runner.chat(me.id)?.groupId).toBe(group);
  vi.mocked(fake.oc.client.session.remove).mockRejectedValueOnce({ _tag: 'SessionNotFoundError' });
  await remove();
  expect(server.runner.groups.list()).toHaveLength(0);
});

test('thread groups: a caller changing access cannot use its old permissions on another group', async () => {
  const fake = fakeOpencode('chat');
  const { post, server } = await boot(fake.oc);
  const { body: me } = await post('/api/chats', { text: 'Coordinator', model: MODEL, access: 'full' });
  const session = fake.sessionId();
  const call = (tool: string, args = {}) => fake.useTool(tool, args, session);
  const { group } = await call('create_group', { name: 'Other work' });
  const { chat } = await call('start_chat', { text: 'Worker', group });
  const changing = server.runner.setAccess(me.id, 'ask');
  const deletion = call('delete_group', { group, deleteChats: true });
  const creation = call('start_chat', { group, text: 'More' });
  await Promise.all([
    changing,
    expect(deletion).rejects.toThrow(/in progress/),
    expect(creation).rejects.toThrow(/in progress/),
  ]);
  expect(server.runner.chat(chat)?.groupId).toBe(group);
  expect(fake.calls.create).toHaveLength(2);
});

test('thread groups: a person starts a chat in a group here and on a paired machine', async () => {
  const { vm, work } = await linked();
  for (const [server, path] of [
    [vm, ''],
    [work, vm.remote],
  ] as const) {
    const { group } = (await server.post('/api/groups/create_group', { name: 'Cortex', access: 'ask' })).body;
    const start = (group: string) => vm.post(`${path}/api/chats`, { text: 'Hi', model: MODEL, group });
    const { body: chat } = await start(group);
    expect(chat.groupId).toBe(group);
    expect(server.server.runner.chat(chat.id)?.groupId).toBe(group);
    expect((await start('gone')).body.error).toMatch(/group not found/i);
  }
});
