import {
  AUTOMATIONS_PATH,
  PING,
  PONG,
  type Artifact,
  type Automation,
  type Bot,
  type Chat,
  type Command,
  type FileRef,
  type Item,
  type MemorySettings,
  type Models,
  type Providers,
  type ServerEvent,
  type VoiceModels,
} from '@acobot/shared';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { join } from 'node:path';
import type { ClientMcpTool } from '@opencode/client/mcp';
import { afterEach, expect, test, vi } from 'vite-plus/test';
import { WebSocket, WebSocketServer } from 'ws';
import { nextRun } from './automations.ts';
import * as claude from './claude.ts';
import type { Memory } from './bots.ts';
import { DEFAULT_BOT, DEFAULT_BOTS, loadItems, openDb, saveItem, setSetting, type Db } from './db.ts';
import type { OcEvent } from './opencode.ts';
import { DECLINED, rulesOf, skillsIn, type Oc } from './runner.ts';
import { automations, bots as botsTable, chats } from './schema.ts';
import { dropSilent, startServer, type Deps } from './server.ts';
import { allowed, openMachines, type Machines } from './machines.ts';
import { openPush } from './push.ts';
import { randomUUID } from 'node:crypto';
import { openVoice, type Engine, type Model, type Voice } from './voice.ts';
import { SHOWN_MAX_BYTES } from './shown.ts';
import { recording } from './fixtures/recording.ts';
import { pushService } from './fixtures/push-service.ts';
import MODELS from './fixtures/models.json' with { type: 'json' };
import PROVIDERS from './fixtures/providers.json' with { type: 'json' };
import SKILLS from './fixtures/skills.json' with { type: 'json' };

const WORK = join(process.env.HOME!, 'acobot-work', 'test');
// A model the recorded list has, with reasoning levels. OpenCode's recorded default is separate: it changes with the
// account, so tests that need it take it from the recording.
const MODEL = 'opencode-go/kimi-k3.1-pro';
const DEFAULT_MODEL = `${MODELS.default.providerID}/${MODELS.default.id}`;

// The call that lets each part of a recording play: what we did right before it, mapped to the client call.
const TRIGGER: Record<string, string> = {
  prompt: 'prompt',
  reply: 'reply',
  'form-reply': 'formReply',
  interrupt: 'interrupt',
  compact: 'compact',
};

// A stand-in for OpenCode that plays a real recording back. Each client call releases the events that followed
// the same call in the recording, under the session id the stand-in handed out.
function fakeOpencode(name: string, defaultModel = MODELS.default) {
  const parts: { trigger: string; events: OcEvent[] }[] = [];
  let recordedSession = '';
  for (const line of recording(name)) {
    if (line._do === 'create') recordedSession = line.session.id;
    else if (TRIGGER[line._do]) parts.push({ trigger: TRIGGER[line._do], events: [] });
    else if (!line._do) parts.at(-1)!.events.push(line);
  }
  const calls: Record<string, any[]> = {};
  const listeners = new Set<(e: OcEvent) => void>();
  let sessionId = '';
  // What the title model answers next, or an error it fails with.
  let titleReply: string | Error | Promise<string> = '"Saying Hi"\n';
  // What removing a session fails with, if anything.
  let removeError: Error | null = null;
  // The skills this server finds, so a test can add one or take one away while acobot runs.
  let skillsFound = SKILLS;
  // The tools acobot gave this server, and whether it took them back.
  let tools: ClientMcpTool[] = [];
  let toolsClosed = false;
  const call = (kind: string, input: any) => {
    (calls[kind] ??= []).push(input);
    const part = parts[0]?.trigger === kind ? parts.shift() : undefined;
    // Played on the next tick, like a real server answering the request first.
    if (part)
      setTimeout(() => {
        for (const event of part.events) {
          const copy = JSON.parse(JSON.stringify(event).replaceAll(recordedSession, sessionId));
          for (const on of listeners) on(copy);
        }
      });
  };
  const oc: Oc = {
    offer: (offered) => ((tools = offered), { close: async () => void (toolsClosed = true) }),
    listen: async (on, signal, connected) => {
      await connected?.();
      return new Promise<void>((resolve) => {
        listeners.add(on);
        signal.addEventListener('abort', () => (listeners.delete(on), resolve()));
      });
    },
    client: {
      message: { list: async () => ({ data: [], cursor: {} }) },
      shell: {},
      experimental: {
        automation: { list: async () => [] },
        job: { list: async () => [], cancel: async (input: unknown) => call('cancel', input) },
      },
      session: {
        create: async (input: any) => (
          call('create', input),
          { id: (sessionId = `ses_test_${name}_${calls.create.length}`) }
        ),
        prompt: async (input: any) => call('prompt', input),
        update: async (input: any) => call('update', input),
        switchModel: async (input: any) => call('switchModel', input),
        interrupt: async (input: any) => call('interrupt', input),
        compact: async (input: any) => call('compact', input),
        remove: async (input: any) => {
          call('remove', input);
          if (removeError) throw removeError;
        },
        // No session is running when the server (re)connects.
        active: async () => ({}),
        instructions: {
          entry: {
            // The real server refuses other keys.
            put: async (input: any) => {
              if (!/^[a-z0-9][a-z0-9._-]*$/.test(input.key))
                throw new Error('Expected a string matching the RegExp ^[a-z0-9][a-z0-9._-]*$');
              call('instructions', input);
            },
          },
        },
        form: { reply: async (input: any) => call('formReply', input) },
      },
      permission: { reply: async (input: any) => call('reply', input) },
      model: {
        list: async () => ({ data: MODELS.list }),
        default: async () => ({ data: defaultModel }),
      },
      // The real server sends the keys themselves too: written into a provider's settings, or saved.
      provider: {
        list: async () => ({
          data: PROVIDERS.providers.map(({ configKey, ...p }) => ({
            ...p,
            ...(configKey && { settings: { apiKey: 'sk-secret' } }),
          })),
        }),
      },
      integration: { list: async () => ({ data: PROVIDERS.integrations }) },
      credential: {
        list: async () => PROVIDERS.credentials.map((c) => ({ ...c, value: { type: 'key', key: 'sk-saved' } })),
        create: async (input: any) => call('createCredential', input),
        remove: async (input: any) => call('removeCredential', input),
      },
      skill: { list: async (input: any) => (call('skills', input), { data: skillsFound }) },
      generate: {
        text: async (input: any) => {
          call('generate', input);
          if (titleReply instanceof Error) throw titleReply;
          return { text: await titleReply };
        },
      },
    } as any,
  };
  return {
    oc,
    calls,
    sessionId: () => sessionId,
    emit(event: OcEvent) {
      for (const on of listeners) on(event);
    },
    titleReply: (reply: typeof titleReply) => (titleReply = reply),
    skills: (list: typeof SKILLS) => (skillsFound = list),
    removeFails: (err: Error) => (removeError = err),
    tools: () => tools.map((t) => t.name),
    toolsClosed: () => toolsClosed,
    // Calls one of acobot's tools the way OpenCode does: the arguments the model gave, and the session that called.
    // Answers with what the model would read, parsed.
    useTool: async (name: string, args: Record<string, unknown>, sessionID?: string) => {
      const result = await tools.find((t) => t.name === name)!.handler(args, { sessionID });
      return JSON.parse((result.content[0] as { text: string }).text);
    },
  };
}

const closers: (() => void)[] = [];
afterEach(() => closers.splice(0).forEach((close) => close()));

// `attach: false` leaves OpenCode away, the way it is while it is still starting.
async function boot(
  oc: Oc,
  db: Db = openDb(':memory:'),
  attach = true,
  voice?: Voice,
  machines?: Machines,
  mcp?: Deps['mcp'],
) {
  // The home folder, with acobot's data in it like on a real machine.
  const home = mkdtempSync(join(WORK + '-'));
  closers.push(() => rmSync(home, { recursive: true, force: true }));
  const uploads = join(home, '.acobot', 'uploads');
  const artifacts = join(home, '.acobot', 'artifacts');
  const bots = join(home, '.acobot', 'bots');
  const models = join(home, '.acobot', 'models');
  const push = join(home, '.acobot', 'push.json');
  const server = await startServer(0, { db, home, uploads, artifacts, bots, models, push, voice, machines, mcp });
  closers.push(server.close);
  if (attach) server.runner.attach(oc);
  const base = `http://127.0.0.1:${server.port}`;
  const post = async (path: string, body: unknown) => {
    const res = await fetch(base + path, { method: 'POST', body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  return { base, post, db, server, home, uploads, artifacts, bots };
}

// Two restored pairs. Replace SSH with a symlink between the private Unix sockets; the
// servers, databases, WebSockets, file storage, tools and engine recordings are real.
async function linked(name = 'chat') {
  const root = mkdtempSync(WORK + '-');
  closers.push(() => rmSync(root, { recursive: true, force: true }));
  const a = { host: 'vm', id: randomUUID(), dir: join(root, 'a') };
  const b = { host: 'work', id: randomUUID(), dir: join(root, 'b') };
  async function start(here: typeof a, there: typeof a, recording: string) {
    mkdirSync(here.dir);
    writeFileSync(join(here.dir, 'machines.json'), JSON.stringify({ id: here.id, peers: [there] }));
    const machines = openMachines(here.dir, 5375, (_, local, remote, signal) => {
      symlinkSync(remote, local);
      signal.addEventListener('abort', () => rmSync(local, { force: true }));
    });
    const engine = fakeOpencode(recording);
    const server = await boot(engine.oc, openDb(':memory:'), true, undefined, machines);
    return { ...server, engine, id: here.id, remote: `/api/remote/${there.id}` };
  }
  const vm = await start(a, b, 'chat');
  const work = await start(b, a, name);
  return { vm, work };
}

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
  expect(work.engine.calls.reply[0]).toMatchObject({ sessionID: work.engine.sessionId(), decision: 'once' });
  expect(vm.engine.calls.reply).toBeUndefined();
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect((b.items.get(card.id) as typeof card).ask?.state).toBe('once');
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
  expect((await vm.post('/api/machines/pair', { host: '-oStrictHostKeyChecking=no' })).status).toBeGreaterThanOrEqual(
    400,
  );
  expect((await vm.post(`/api/machines/${work.id}/disconnect`, {})).body).toEqual([]);
  expect((await fetch(vm.base + vm.remote + '/api/health')).ok).toBe(false);
  expect((await fetch(work.base + work.remote + '/api/health')).ok).toBe(false);
});

// A browser: keeps the chat list and the items of the chat it has open, like the web app does.
async function browser(base: string) {
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws?groups=1&artifacts=1');
  closers.push(() => ws.close());
  const state = {
    artifacts: new Map<string, Artifact>(),
    chats: new Map<string, Chat>(),
    groups: new Map<string, string>(),
    wakes: new Map<string, number>(),
    items: new Map<string, Item>(),
    automations: new Map<string, Automation>(),
    utcOffset: null as number | null,
  };
  ws.on('message', (raw) => {
    const e = JSON.parse(String(raw)) as ServerEvent;
    if (e.type === 'hello') e.chats.forEach((c) => state.chats.set(c.id, c));
    if (e.type === 'hello' || e.type === 'groups') {
      state.groups.clear();
      e.groups.forEach((g) => state.groups.set(g.id, g.name));
    }
    if (e.type === 'hello' || e.type === 'wakes') {
      state.wakes.clear();
      for (const [id, due] of Object.entries(e.wakes)) state.wakes.set(id, due);
    }
    if (e.type === 'hello') e.automations.forEach((a) => state.automations.set(a.id, a));
    if (e.type === 'hello') state.utcOffset = e.utcOffset;
    if (e.type === 'automation') state.automations.set(e.automation.id, e.automation);
    if (e.type === 'automation-gone') state.automations.delete(e.id);
    if (e.type === 'chat') state.chats.set(e.chat.id, e.chat);
    if (e.type === 'deleted') state.chats.delete(e.id);
    if (e.type === 'items') e.items.forEach((i) => state.items.set(i.id, i));
    if (e.type === 'item') state.items.set(e.item.id, e.item);
    if (e.type === 'artifacts') e.artifacts.forEach((a) => state.artifacts.set(a.id, a));
    if (e.type === 'delta') {
      const item = state.items.get(e.itemId);
      if (item?.kind === 'message') item.text += e.text;
    }
  });
  await new Promise((r) => ws.once('open', r));
  // Opens a chat and waits for what is in it so far. Everything after arrives as it happens.
  const open = (chatId: string) => {
    ws.send(JSON.stringify({ type: 'open', chatId }));
    return new Promise<void>((resolve) => {
      const done = (raw: unknown) => JSON.parse(String(raw)).type === 'items' && (ws.off('message', done), resolve());
      ws.on('message', done);
    });
  };
  // Says no chat is on screen (the list, or the new chat screen).
  const close = () => ws.send(JSON.stringify({ type: 'open', chatId: null }));
  return { ...state, open, close };
}

// A voice with a tiny model and a fake engine, so a test downloads and hears nothing real.
function voiceWith(dir: string) {
  const tiny: Model = {
    id: 'tiny',
    name: 'Tiny',
    bytes: 8,
    languages: 'none',
    kind: 'parakeet',
    folder: 'tiny',
    files: [{ name: 'a.onnx', bytes: 4, urls: ['https://example.com/a'] }],
  };
  const engine: Engine = {
    detector: () => {
      const waiting: Float32Array[] = [];
      return {
        accept: (samples) => waiting.push(samples),
        ready: () => waiting.length > 0,
        take: () => waiting.shift()!,
        flush: () => {},
      };
    },
    transcribe: async () => 'hello',
  };
  return openVoice({
    dir,
    picked: () => '',
    pick: () => {},
    engine,
    download: async () => new Response(new Uint8Array(4)),
    catalog: [tiny],
  });
}

const until = async (check: () => unknown) => {
  for (let i = 0; i < 200 && !(await check()); i++) await new Promise((r) => setTimeout(r, 10));
  expect(await check()).toBeTruthy();
};
const kinds = (items: Map<string, Item>) => [...items.values()].sort((a, b) => a.at - b.at).map((i) => i.kind);

test('a new chat starts a session with the bot prompt and streams the answer to an open browser', async () => {
  const fake = fakeOpencode('chat');
  const { base, post, home } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect(chat.botId).toBe(DEFAULT_BOT.id);
  expect(fake.calls.create[0]).toEqual({
    location: { directory: home },
    model: { providerID: 'opencode-go', id: 'kimi-k3.1-pro' },
    permissions: rulesOf('ask', '.acobot/bots/acobot/MEMORY.md'),
  });
  expect(fake.calls.instructions[0]).toMatchObject({ sessionID: fake.sessionId(), key: 'acobot.bot' });
  expect(fake.calls.instructions[0].value.startsWith(DEFAULT_BOT.prompt)).toBe(true);
  expect(fake.calls.prompt[0]).toMatchObject({ sessionID: fake.sessionId(), text: 'say hi', files: [] });
  expect(chat.title).toBe('say hi');
  expect(kinds(b.items)).toEqual(['message', 'message']);
  // It was on screen the whole time, so nothing is unread.
  expect(b.chats.get(chat.id)?.unread).toBe(false);
});

test('a preview leaves unread and subscriptions alone and a cached open still streams the next turn', async () => {
  const { base, db, post } = await boot(fakeOpencode('chat').oc);
  for (const id of ['a', 'b']) {
    db.insert(chats)
      .values({
        id,
        sessionId: id,
        botId: DEFAULT_BOT.id,
        title: id,
        status: 'idle',
        access: 'ask',
        unread: true,
        createdAt: 0,
        updatedAt: 0,
      })
      .run();
    saveItem(db, id, { id: 'initial', kind: 'message', by: 'user', at: 1, text: 'hello' });
  }
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws');
  closers.push(() => ws.close());
  const received: ServerEvent[] = [];
  ws.on('message', (raw) => received.push(JSON.parse(String(raw))));
  await until(() => received.some((e) => e.type === 'hello'));
  const open = (chatId: string, options = {}) => ws.send(JSON.stringify({ type: 'open', chatId, ...options }));
  const pages = () => received.filter((e) => e.type === 'items');
  const unread = (id: string) => db.select().from(chats).where(eq(chats.id, id)).get()!.unread;
  open('a');
  open('b', { preview: true });
  await until(() => pages().length === 2);
  expect(unread('a')).toBe(false);
  expect(unread('b')).toBe(true);
  const preview = pages()[1];
  expect(preview).toMatchObject({ chatId: 'b', preview: true, version: expect.any(Number) });
  const send = async (id: string) => {
    await post('/api/chats/' + id + '/messages', { text: 'more', files: [] });
    await until(() =>
      received.some((e) => e.type === 'item' && e.chatId === id && e.item.kind === 'message' && e.item.text === 'more'),
    );
  };
  await send('a');
  open('b', { known: preview.version });
  await until(() => !unread('b'));
  await send('b');
  expect(pages()).toHaveLength(2);
});

test('a large live tool result stays on the server until the card opens', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  const data = { sessionID: fake.sessionId(), id: 'large-tool', name: 'shell' };
  const output = 'line of output\n'.repeat(1000);
  fake.emit({ type: 'session.tool.input.started', data });
  fake.emit({ type: 'session.tool.success', data: { ...data, content: [{ type: 'text', text: output }] } });
  await until(() => (b.items.get(data.id) as { state?: string })?.state === 'done');
  expect(b.items.get(data.id)).toMatchObject({ output: '', hasOutput: true });
  const res = await fetch(base + '/api/chats/' + chat.id + '/tools/' + data.id);
  expect(await res.json()).toEqual({ output, children: [] });
});

test('after each call the chat says how full its context window is, and the number stays for a browser that comes later', async () => {
  const { base, post } = await boot(fakeOpencode('chat').oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  // Nothing has been answered in this chat yet.
  expect(chat.contextUsed).toBe(null);
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  // What the recorded call read (input 12182 + cache.read 2688) plus what it wrote (output 8).
  expect(b.chats.get(chat.id)?.contextUsed).toBe(14878);
  // A browser that opens later gets it with the chat list, from the stored chat and not from the stream.
  const later = await browser(base);
  expect(later.chats.get(chat.id)?.contextUsed).toBe(14878);
});

test('a chat nobody is looking at turns unread when it finishes, and opening it clears that', async () => {
  const { base, post } = await boot(fakeOpencode('tool-full').oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'list files', files: [], access: 'full', model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect(b.chats.get(chat.id)?.unread).toBe(true);
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.unread === false);
});

test('a chat that ended on an error says so in the list until the next message', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'full', model: MODEL });
  const list = () => b.chats.get(chat.id);
  await until(() => list()?.status === 'idle');
  expect(list()).toMatchObject({ unread: true, failed: false });
  const sessionID = fake.sessionId();
  fake.emit({ type: 'session.execution.started', data: { sessionID } } as any);
  await until(() => list()?.status === 'working');
  fake.emit({
    type: 'session.execution.failed',
    data: { sessionID, error: { type: 'api', message: 'Out of credits' } },
  } as any);
  await until(() => list()?.status === 'idle');
  expect(list()).toMatchObject({ unread: true, failed: true, preview: 'Out of credits' });
  // A browser that opens later hears it too.
  expect((await browser(base)).chats.get(chat.id)?.failed).toBe(true);
  await post(`/api/chats/${chat.id}/messages`, { text: 'try again', files: [] });
  await until(() => list()?.failed === false);
  expect(list()?.preview).not.toBe('Out of credits');
});

test('a chat says when its status last changed, so the list can show how long it has been working', async () => {
  const { base, post } = await boot(fakeOpencode('ask-allow').oc);
  const b = await browser(base);
  const before = Date.now();
  const { body: chat } = await post('/api/chats', { text: 'make a note', files: [], access: 'ask', model: MODEL });
  expect(chat.status).toBe('working');
  expect(chat.statusAt).toBeGreaterThanOrEqual(before);
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'needs');
  const asked = b.chats.get(chat.id)!.statusAt;
  expect(asked).toBeGreaterThanOrEqual(chat.statusAt);
  const card = [...b.items.values()].find((i) => i.kind === 'tool') as Extract<Item, { kind: 'tool' }>;
  await new Promise((r) => setTimeout(r, 5));
  await post(`/api/chats/${chat.id}/asks/${card.ask!.requestId}`, { decision: 'once' });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect(b.chats.get(chat.id)!.statusAt).toBeGreaterThan(asked);
});

test('in ask mode a command waits for an approval card, and Allow once lets it run', async () => {
  const fake = fakeOpencode('ask-allow');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'make a note', files: [], access: 'ask', model: MODEL });
  await b.open(chat.id);
  await until(
    () => b.chats.get(chat.id)?.status === 'needs' && [...b.items.values()].some((i) => i.kind === 'tool' && i.ask),
  );
  const card = [...b.items.values()].find((i) => i.kind === 'tool') as Extract<Item, { kind: 'tool' }>;
  expect(card.ask?.state).toBe('pending');
  await post(`/api/chats/${chat.id}/asks/${card.ask!.requestId}`, { decision: 'once' });
  expect(fake.calls.reply[0]).toEqual({
    sessionID: fake.sessionId(),
    requestID: card.ask!.requestId,
    decision: 'once',
  });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect((b.items.get(card.id) as typeof card).ask?.state).toBe('once');
});

test('Deny sends a reason along, so the bot keeps the turn and explains', async () => {
  const fake = fakeOpencode('ask-deny');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'delete note', files: [], access: 'ask', model: MODEL });
  await b.open(chat.id);
  await until(
    () => b.chats.get(chat.id)?.status === 'needs' && [...b.items.values()].some((i) => i.kind === 'tool' && i.ask),
  );
  const card = [...b.items.values()].find((i) => i.kind === 'tool') as Extract<Item, { kind: 'tool' }>;
  await post(`/api/chats/${chat.id}/asks/${card.ask!.requestId}`, { decision: 'reject' });
  expect(fake.calls.reply[0]).toMatchObject({ decision: 'reject', message: DECLINED });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect(kinds(b.items).at(-1)).toBe('message');
});

test('a question form is answered from the browser', async () => {
  const fake = fakeOpencode('question');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'ask me', files: [], access: 'full', model: MODEL });
  await b.open(chat.id);
  await until(() => [...b.items.values()].some((i) => i.kind === 'form'));
  const form = [...b.items.values()].find((i) => i.kind === 'form') as Extract<Item, { kind: 'form' }>;
  await post(`/api/chats/${chat.id}/forms/${form.formId}`, { answer: { q0: 'Coffee' } });
  expect(fake.calls.formReply[0]).toEqual({
    sessionID: fake.sessionId(),
    formID: form.formId,
    answer: { q0: 'Coffee' },
  });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect((b.items.get(form.id) as typeof form).state).toBe('answered');
});

test('an uploaded file is saved on disk and handed to OpenCode by path', async () => {
  const fake = fakeOpencode('file');
  const { base, post, uploads } = await boot(fake.oc);
  const res = await fetch(base + '/api/files', {
    method: 'POST',
    body: 'The secret word is pineapple.\n',
    headers: { 'x-file-name': encodeURIComponent('../my notes.txt') },
  });
  const file = (await res.json()) as FileRef;
  // The name cannot point outside the upload folder.
  expect(file.name).toBe('_my notes.txt');
  const path = join(uploads, file.id, file.name);
  expect(readFileSync(path, 'utf8')).toBe('The secret word is pineapple.\n');
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', {
    text: 'what does it say?',
    files: [file.id],
    access: 'full',
    model: MODEL,
  });
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'idle' && b.items.size > 1);
  expect(fake.calls.prompt[0].files).toEqual([
    { uri: `file://${path}`, name: file.name, description: `Uploaded by the user, saved at ${path}` },
  ]);
  const sent = [...b.items.values()].find((i) => i.kind === 'message' && i.by === 'user') as Extract<
    Item,
    { kind: 'message' }
  >;
  expect(sent.files).toEqual([file]);
  // The file can be downloaded again, and only real uploads can.
  expect(await (await fetch(`${base}/api/files/${file.id}`)).text()).toBe('The secret word is pineapple.\n');
  expect((await fetch(`${base}/api/files/..%2F..%2Fetc`)).status).toBe(404);
  // A message naming a file that was never uploaded is refused.
  expect((await post('/api/chats', { text: 'x', files: ['nope'], access: 'full', model: MODEL })).status).toBe(400);
});

test('a reply can show images and pages from anywhere, but not uploads or other kinds', async () => {
  const fake = fakeOpencode('chat');
  const { base, home, uploads } = await boot(fake.oc);
  const shown = (path: unknown) => fetch(`${base}/api/shown?path=${encodeURIComponent(String(path))}`);
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  mkdirSync(join(home, 'out'), { recursive: true });
  writeFileSync(join(home, 'out', 'chart.png'), PNG);
  writeFileSync(join(home, 'out', 'page.html'), '<script>document.cookie</script>');
  writeFileSync(join(home, 'out', 'legacy.htm'), '<p>old page</p>');
  writeFileSync(join(home, 'out', 'notes.txt'), 'not shown');
  // A link named like an image, to a file that is not one, and one with no kind in its name.
  symlinkSync(join(home, 'out', 'notes.txt'), join(home, 'out', 'sneaky.png'));
  symlinkSync(join(home, 'out', 'page.html'), join(home, 'out', 'latest'));
  // An image someone uploaded from the message box.
  const res = await fetch(base + '/api/files', {
    method: 'POST',
    body: 'private',
    headers: { 'x-file-name': encodeURIComponent('secret.png') },
  });
  const uploaded = (await res.json()) as FileRef;
  const uploadedPath = join(uploads, uploaded.id, uploaded.name);
  // A file outside the home folder, and one over the size cap.
  const outside = mkdtempSync(join(home, '..', 'outside-'));
  closers.push(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'elsewhere.png'), PNG);
  writeFileSync(join(home, 'out', 'huge.png'), Buffer.alloc(SHOWN_MAX_BYTES + 1));

  const png = await shown('out/chart.png');
  expect(png.status).toBe(200);
  expect(png.headers.get('content-type')).toBe('image/png');
  expect(png.headers.get('x-content-type-options')).toBe('nosniff');
  expect(png.headers.get('content-security-policy')).toMatch(/^default-src 'none'/);
  expect(Buffer.from(await png.arrayBuffer())).toEqual(PNG);
  // The same file by its full path, from outside the home folder, and through a link.
  expect((await shown(join(home, 'out', 'chart.png'))).status).toBe(200);
  expect((await shown(join(outside, 'elsewhere.png'))).status).toBe(200);
  symlinkSync(join(outside, 'elsewhere.png'), join(home, 'out', 'link.png'));
  expect((await shown('out/link.png')).status).toBe(200);
  // The same image kind under its other name.
  writeFileSync(join(home, 'out', 'photo.jpg'), PNG);
  symlinkSync(join(home, 'out', 'photo.jpg'), join(home, 'out', 'alias.jpeg'));
  expect((await shown('out/alias.jpeg')).status).toBe(200);

  // A page runs scripts, but in a sandbox with its own origin, so it never gets the app or its data.
  const page = await shown('out/page.html');
  expect(page.headers.get('content-type')).toMatch(/^text\/html/);
  expect(page.headers.get('content-security-policy')).toMatch(/^sandbox allow-scripts allow-popups/);
  expect(page.headers.get('content-security-policy')).not.toMatch(/same-origin/);
  expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
  expect(page.headers.get('content-security-policy')).toContain("script-src 'unsafe-inline'");
  expect(page.headers.get('content-security-policy')).toContain("connect-src 'none'");
  expect(page.headers.get('content-security-policy')).toContain("form-action 'none'");
  expect(await page.text()).toBe('<script>document.cookie</script>');
  expect((await shown('out/legacy.htm')).headers.get('content-type')).toMatch(/^text\/html/);

  for (const path of [
    'out/notes.txt',
    'out/sneaky.png',
    'out/latest',
    uploadedPath,
    'out/huge.png',
    'out',
    'out/gone.png',
    '',
  ])
    expect((await shown(path)).status, path).toBe(404);
});

test('switching to full access changes the session rules', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'hi', files: [], access: 'ask', model: MODEL });
  const res = await post(`/api/chats/${chat.id}/access`, { access: 'full' });
  expect(res.body.access).toBe('full');
  expect(fake.calls.update[0]).toEqual({
    sessionID: fake.sessionId(),
    permissions: rulesOf('full', '.acobot/bots/acobot/MEMORY.md'),
  });
  await until(() => b.chats.get(chat.id)?.access === 'full');
  expect((await post(`/api/chats/${chat.id}/access`, { access: 'root' })).status).toBe(400);
});

test('Stop interrupts the session and the chat says it stopped', async () => {
  const fake = fakeOpencode('interrupt');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'sleep', files: [], access: 'full', model: MODEL });
  await b.open(chat.id);
  await until(() => [...b.items.values()].some((i) => i.kind === 'tool'));
  await post(`/api/chats/${chat.id}/stop`, {});
  expect(fake.calls.interrupt[0]).toEqual({ sessionID: fake.sessionId() });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect(kinds(b.items).at(-1)).toBe('notice');
  // The stopped call had read the chat before it was cut, so the bar knows that much.
  expect(b.chats.get(chat.id)?.contextUsed).toBe(14972);
});

test('deleting a chat removes it for good: from every browser, the database and OpenCode', async () => {
  const fake = fakeOpencode('chat');
  const { base, post, db } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect((await post(`/api/chats/${chat.id}/delete`, {})).status).toBe(200);
  expect(fake.calls.remove[0]).toEqual({ sessionID: fake.sessionId() });
  await until(() => !b.chats.has(chat.id));
  expect(db.select().from(chats).all()).toEqual([]);
  expect(loadItems(db, chat.id)).toEqual([]);
  // A browser that connects later does not see it either, and it cannot be deleted twice.
  expect((await browser(base)).chats.size).toBe(0);
  expect((await post(`/api/chats/${chat.id}/delete`, {})).status).toBe(404);
});

test('a chat is still deleted when OpenCode cannot remove its session', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  fake.removeFails(new Error('Session not found'));
  expect((await post(`/api/chats/${chat.id}/delete`, {})).status).toBe(200);
  await until(() => !b.chats.has(chat.id));
});

test('a message still waiting on OpenCode when its chat is deleted does not take the server down', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  let fail: ((err: Error) => void) | undefined;
  (fake.oc.client.session as any).compact = () => new Promise((_, reject) => (fail = reject));
  await post(`/api/chats/${chat.id}/messages`, { text: '/compact', files: [] });
  await until(() => fail);
  await post(`/api/chats/${chat.id}/delete`, {});
  fail!(new Error('Session not found'));
  await until(() => !b.chats.has(chat.id));
  expect((await fetch(base + '/api/health')).status).toBe(200);
});

test('after a restart, a chat whose session is gone is settled and its waiting card expires', async () => {
  const db = openDb(':memory:');
  const first = fakeOpencode('ask-allow');
  const one = await boot(first.oc, db);
  const b = await browser(one.base);
  const { body: chat } = await one.post('/api/chats', { text: 'make a note', files: [], access: 'ask', model: MODEL });
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'needs');
  one.server.close();
  // A new server on the same database, with an OpenCode that has no running sessions.
  const two = await boot(fakeOpencode('chat').oc, db);
  const c = await browser(two.base);
  await c.open(chat.id);
  await until(() => c.chats.get(chat.id)?.status === 'idle');
  await until(() => {
    const card = [...c.items.values()].find((i) => i.kind === 'tool');
    return card?.kind === 'tool' && card.ask?.state === 'expired';
  });
  expect(db.select().from(chats).get()?.status).toBe('idle');
});

test('a page from another site cannot drive the server', async () => {
  const { base } = await boot(fakeOpencode('chat').oc);
  const res = await fetch(base + '/api/chats', {
    method: 'POST',
    body: '{}',
    headers: { origin: 'https://evil.example' },
  });
  expect(res.status).toBe(403);
});

test('a chat you left turns unread when it finishes', async () => {
  const fake = fakeOpencode('ask-allow');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'make a note', files: [], access: 'ask', model: MODEL });
  await b.open(chat.id);
  await until(() => [...b.items.values()].some((i) => i.kind === 'tool' && i.ask));
  const card = [...b.items.values()].find((i) => i.kind === 'tool') as Extract<Item, { kind: 'tool' }>;
  b.close();
  await new Promise((r) => setTimeout(r, 50));
  await post(`/api/chats/${chat.id}/asks/${card.ask!.requestId}`, { decision: 'once' });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect(b.chats.get(chat.id)?.unread).toBe(true);
});

test('a message for a chat that does not exist is refused and the server keeps running', async () => {
  const { post } = await boot(fakeOpencode('chat').oc);
  expect((await post('/api/chats/nope/messages', { text: 'x', files: [] })).status).toBe(404);
  await new Promise((r) => setTimeout(r, 50));
  expect((await post('/api/chats', { text: 'still here', files: [], access: 'ask', model: MODEL })).status).toBe(200);
});

test('a page reaching the server under some other name is refused, even with a matching origin', async () => {
  const { base } = await boot(fakeOpencode('chat').oc);
  const headers = { 'x-forwarded-host': 'evil.example:5374', origin: 'http://evil.example:5374' };
  expect((await fetch(base + '/api/chats', { method: 'POST', body: '{}', headers })).status).toBe(403);
  const tailscale = { 'x-forwarded-host': 'box.tail123.ts.net', origin: 'https://box.tail123.ts.net' };
  expect((await fetch(base + '/api/health', { headers: tailscale })).status).toBe(200);
});

test('a subagent asking for approval shows a card in its chat, and the answer goes to the subagent', async () => {
  const fake = fakeOpencode('ask-subagent');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'delegate it', files: [], access: 'ask', model: MODEL });
  await b.open(chat.id);
  const pending = () =>
    [...b.items.values()].find((i) => i.kind === 'tool' && i.ask?.state === 'pending') as
      | Extract<Item, { kind: 'tool' }>
      | undefined;
  // In the recording the subagent asks twice, then the main session asks once.
  const askedBy: string[] = [];
  for (let answered = 0; answered < 3; answered++) {
    await until(() => pending() && b.chats.get(chat.id)?.status === 'needs');
    // The card asks are the subagent's until the last one. Its first call has finished by the second ask, while the
    // chat's own session has not finished one yet, so the subagent's usage must not have filled the bar.
    if (answered === 1) expect(b.chats.get(chat.id)?.contextUsed).toBe(null);
    const card = pending()!;
    askedBy.push(card.ask!.sessionId);
    await post(`/api/chats/${chat.id}/asks/${card.ask!.requestId}`, { decision: 'once' });
    expect(fake.calls.reply.at(-1).sessionID).toBe(card.ask!.sessionId);
    await until(
      () => b.items.get(card.id)?.kind === 'tool' && (b.items.get(card.id) as typeof card).ask?.state === 'once',
    );
  }
  expect(askedBy[0]).not.toBe(fake.sessionId());
  expect(askedBy[2]).toBe(fake.sessionId());
  // A subagent searching past chats does not find the chat it works for.
  expect(await fake.useTool('search_chats', { query: 'delegate' }, askedBy[0])).toEqual([]);
  expect((await fake.useTool('search_chats', { query: 'delegate' }))[0].chat).toBe(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  // The subagent ran calls of its own, but the bar follows the chat's own session: its last call took 15256.
  expect(b.chats.get(chat.id)?.contextUsed).toBe(15256);
  // The commands ran, the subagent's too, and only the ones that asked are in the chat.
  const cards = [...b.items.values()].filter((i) => i.kind === 'tool' && i.ask) as Extract<Item, { kind: 'tool' }>[];
  expect(cards.map((c) => c.state)).toEqual(['done', 'done', 'done']);
  // The subagent's own commands sit under the card that started it, not in the chat's own flow.
  const subagent = [...b.items.values()].find((i) => i.kind === 'tool' && i.name === 'subagent') as Extract<
    Item,
    { kind: 'tool' }
  >;
  const nested = [...b.items.values()].filter((i) => i.parent === subagent.id) as Extract<Item, { kind: 'tool' }>[];
  expect(nested.map((i) => `${i.name}:${i.state}`)).toEqual(['shell:done', 'shell:done']);
  // The report is the subagent's own words, without the tag that names its session.
  expect(subagent.output).toContain('Task complete.');
  expect(subagent.output).not.toContain('<subagent');
  // An answer for something nothing waits for is refused.
  expect((await post(`/api/chats/${chat.id}/asks/per_nope`, { decision: 'once' })).status).toBe(404);
});

test('the model list has every provider with a key except hidden ones, plus free OpenCode models, and new chats start on the default', async () => {
  const { base } = await boot(fakeOpencode('chat').oc);
  const { models, default: fallback } = (await (await fetch(base + '/api/models')).json()) as Models;
  // OpenCode's free ones. Some OpenAI image models also claim a cost of 0, and must not show up: OpenAI starts hidden.
  const free = MODELS.list.filter((m) => m.providerID === 'opencode' && m.cost.every((c) => !c.input && !c.output));
  const rest = MODELS.list.filter((m) => !['opencode', 'openai'].includes(m.providerID));
  expect(models.length).toBe(free.length + rest.length);
  expect(models.some((m) => m.id.startsWith('openai/'))).toBe(false);
  // By provider name, free last.
  expect([...new Set(models.map((m) => m.group))]).toEqual([
    'DeepSeek',
    'Experiential Labs',
    'OpenCode Go',
    'OpenScale',
    'Refuseless',
    'Free',
  ]);
  // DeepSeek's own API, with the levels and the 1M window its API reports.
  expect(models.find((m) => m.id === 'deepseek/deepseek-v4-pro')).toEqual({
    id: 'deepseek/deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    group: 'DeepSeek',
    levels: ['none', 'low', 'high', 'max'],
    context: 1_048_576,
  });
  // From OpenCode's catalog, with the levels Refuseless's own API lists.
  expect(models.find((m) => m.id === 'refuseless/glm-5.3-abliterated')).toEqual({
    id: 'refuseless/glm-5.3-abliterated',
    name: 'GLM 5.3 Abliterated',
    group: 'Refuseless',
    levels: ['low', 'high', 'max'],
    context: 1_048_576,
  });
  expect(models.find((m) => m.id === 'explabs/glm-5.3-uncensored')).toEqual({
    id: 'explabs/glm-5.3-uncensored',
    name: 'glm-5.3-uncensored',
    group: 'Experiential Labs',
    levels: ['low', 'medium', 'high'],
    context: 1_048_576,
  });
  expect(models.find((m) => m.id === 'opencode/big-pickle')).toEqual({
    id: 'opencode/big-pickle',
    name: 'Big Pickle',
    group: 'Free',
    levels: [],
    context: 200_000,
  });
  // Levels are the model's own, cheapest first, and not every model has them.
  expect(models.find((m) => m.id === 'opencode-go/glm-5.3')?.levels).toEqual(['low', 'high', 'max']);
  expect(models.find((m) => m.id === 'opencode-go/kimi-k3')?.levels).toEqual(['max']);
  // The bar under the last message needs how much each model keeps in view, which every model of the catalog has.
  expect(models.every((m) => m.context > 0)).toBe(true);
  expect(models.find((m) => m.id === MODEL)?.context).toBe(1_048_576);
  expect(fallback).toBe(DEFAULT_MODEL);
});

test('settings list the providers in use and the catalog ones a key can be added for, and never a key', async () => {
  const { base } = await boot(fakeOpencode('chat').oc);
  const res = await fetch(base + '/api/providers');
  const text = await res.text();
  expect(text).not.toContain('sk-secret');
  expect(text).not.toContain('sk-saved');
  const { connected, catalog } = JSON.parse(text) as Providers;
  // Free OpenCode models count; paid ones need OpenCode credits and do not.
  const free = MODELS.list.filter((m) => m.providerID === 'opencode' && m.cost.every((c) => !c.input && !c.output));
  const keyed = { key: true, hidden: false };
  expect(connected).toEqual([
    { id: 'deepseek', name: 'DeepSeek', models: 2, ...keyed, removable: true },
    // Its key is written into OpenCode's config, so only that config can remove it.
    { id: 'explabs', name: 'Experiential Labs', models: 5, ...keyed, removable: false },
    { id: 'openai', name: 'OpenAI', models: 71, key: true, hidden: true, removable: true },
    { id: 'opencode', name: 'OpenCode', models: free.length, ...keyed, removable: false },
    { id: 'opencode-go', name: 'OpenCode Go', models: 31, ...keyed, removable: true },
    // Written into OpenCode's config without a key.
    { id: 'openscale', name: 'OpenScale', models: 6, key: false, hidden: false, removable: false },
    { id: 'refuseless', name: 'Refuseless', models: 5, ...keyed, removable: true },
  ]);
  // The catalog leaves out providers in use and ones that ask more than a key.
  expect(catalog.find((p) => p.id === 'openrouter')).toEqual({ id: 'openrouter', name: 'OpenRouter' });
  expect(catalog.some((p) => connected.some((c) => c.id === p.id))).toBe(false);
  const asksMore = PROVIDERS.integrations.filter((i) => i.methods.every((m) => m.type !== 'key' || 'form' in m));
  expect(asksMore.length).toBeGreaterThan(0);
  expect(catalog.some((p) => asksMore.some((i) => i.id === p.id))).toBe(false);
});

test('models sharing an upstream modelID keep distinct picker ids and Fast can be selected', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  await post('/api/providers/openai', { hidden: false });
  const { models } = (await (await fetch(base + '/api/models')).json()) as Models;
  // The recorded OpenAI catalog has Fast, Pro and Flex entries sharing the base modelID.
  expect(new Set(models.map((m) => m.id)).size).toBe(models.length);
  for (const m of MODELS.list.filter((m) => m.providerID === 'openai')) {
    expect(models.find((listed) => listed.id === `openai/${m.id}`)?.name).toBe(m.name);
  }
  const fast = 'openai/gpt-6-astra-fast';
  expect((await post('/api/settings', { defaultModel: fast })).body.default).toBe(fast);
  const { body: chat, status } = await post('/api/chats', { text: 'hi', files: [], access: 'ask' });
  expect(status).toBe(200);
  expect(chat.model).toBe(fast);
  expect(fake.calls.create[0].model).toEqual({ providerID: 'openai', id: 'gpt-6-astra-fast' });
  await post(`/api/chats/${chat.id}/model`, { model: 'openai/gpt-6-astra' });
  await post(`/api/chats/${chat.id}/model`, { model: fast });
  expect(fake.calls.switchModel.at(-1).model).toEqual({ providerID: 'openai', id: 'gpt-6-astra-fast' });
});

test('OpenCode default uses the catalog entry id, not the upstream modelID', async () => {
  const fast = MODELS.list.find((m) => m.id === 'gpt-6-astra-fast')!;
  const fake = fakeOpencode('chat', fast);
  const { base, post } = await boot(fake.oc);
  await post('/api/providers/openai', { hidden: false });
  const models = (await (await fetch(base + '/api/models')).json()) as Models;
  expect(models.default).toBe('openai/gpt-6-astra-fast');
});

test('a key added in settings is saved in OpenCode, for a catalog provider or one from its config, and removing a provider removes only the keys acobot can', async () => {
  const fake = fakeOpencode('chat');
  const { post } = await boot(fake.oc);
  expect((await post('/api/providers/openrouter', { key: '  sk-or-new  ' })).status).toBe(200);
  await post('/api/providers/openscale', { key: 'sk-os' });
  expect(fake.calls.createCredential).toEqual([
    { integrationID: 'openrouter', value: { type: 'key', key: 'sk-or-new' } },
    { integrationID: 'openscale', value: { type: 'key', key: 'sk-os' } },
  ]);
  expect((await post('/api/providers/openrouter', { key: ' ' })).status).toBe(400);
  // OpenCode Go has two keys from its login; both go.
  await post('/api/providers/opencode-go/delete', {});
  const go = PROVIDERS.credentials.filter((c) => c.integrationID === 'opencode-go');
  expect(go).toHaveLength(2);
  expect(fake.calls.removeCredential).toEqual(go.map((c) => ({ credentialID: c.id })));
  // A provider from OpenCode's config has no keys acobot can remove.
  await post('/api/providers/explabs/delete', {});
  expect(fake.calls.removeCredential).toHaveLength(go.length);
});

test('a hidden provider leaves the picker and can be shown again; OpenAI starts hidden', async () => {
  const { base, post } = await boot(fakeOpencode('chat').oc);
  const groups = async () =>
    new Set(((await (await fetch(base + '/api/models')).json()) as Models).models.map((m) => m.group));
  const hide = await post('/api/providers/refuseless', { hidden: true });
  expect(hide.body.connected.find((p: any) => p.id === 'refuseless').hidden).toBe(true);
  expect((await groups()).has('Refuseless')).toBe(false);
  await post('/api/providers/openai', { hidden: false });
  expect((await groups()).has('OpenAI')).toBe(true);
  await post('/api/providers/refuseless', { hidden: false });
  expect((await groups()).has('Refuseless')).toBe(true);
  // A chat cannot start on a hidden model.
  await post('/api/providers/openai', { hidden: true });
  expect((await post('/api/chats', { text: 'hi', files: [], access: 'ask', model: 'openai/gpt-6-sol' })).status).toBe(
    400,
  );
});

test('the default model is saved in settings, and only a model from the list can be picked', async () => {
  const fake = fakeOpencode('chat');
  const { base, post, db } = await boot(fake.oc);
  const res = await post('/api/settings', { defaultModel: 'opencode/big-pickle' });
  expect(res.body.default).toBe('opencode/big-pickle');
  expect(((await (await fetch(base + '/api/models')).json()) as Models).default).toBe('opencode/big-pickle');
  expect((await post('/api/settings', { defaultModel: 'openai/gpt-6-sol' })).status).toBe(400);
  const openai = { text: 'hi', files: [], access: 'ask', model: 'openai/gpt-6-sol' };
  expect((await post('/api/chats', openai)).status).toBe(400);
  // Without a model a chat starts on the default.
  const plain = await post('/api/chats', { text: 'hi', files: [], access: 'ask' });
  expect(plain.body.model).toBe('opencode/big-pickle');
  expect(fake.calls.create[0].model).toEqual({ providerID: 'opencode', id: 'big-pickle' });
  // A saved default that is no longer offered falls back to OpenCode's own.
  setSetting(db, 'defaultModel', 'opencode/gone-free');
  expect(((await (await fetch(base + '/api/models')).json()) as Models).default).toBe(DEFAULT_MODEL);
});

test('new chats use the global harness after restart, with independent model defaults and temporary fallback', async () => {
  const dir = mkdtempSync(WORK + '-');
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'settings.db');
  const first = await boot(fakeOpencode('chat').oc, openDb(file));
  const path = '/api/settings/harness';
  const read = async (base: string, url = path) => (await fetch(base + url)).json();
  expect(await read(first.base)).toEqual({ engine: 'opencode' });
  await first.post('/api/settings', { defaultModel: MODEL });
  const discover = vi.spyOn(claude, 'discoverClaude').mockResolvedValue({
    commands: [],
    models: ['sonnet', 'haiku'].map((id) => ({ id, name: id, group: 'Claude Code', levels: [], context: 200000 })),
  });
  await first.post('/api/settings', { engine: 'claude', defaultModel: 'haiku' });
  expect((await first.post(path, { engine: 'claude' })).status).toBe(200);
  expect((await first.post(path, { engine: 'unknown' })).status).toBe(400);
  first.server.close();
  const { base, post } = await boot(fakeOpencode('chat').oc, openDb(file));
  const auto = '/api/models?engine=default';
  expect(await read(base, auto)).toMatchObject({ engine: 'claude', default: 'haiku' });
  const manual = await post('/api/chats', { text: 'hi', engine: 'opencode' });
  expect(manual.body).toMatchObject({ engine: 'opencode', model: MODEL });
  discover.mockRejectedValue(new Error('offline'));
  expect(await read(base, auto)).toMatchObject({ engine: 'opencode', default: MODEL });
  expect((await post('/api/chats', { text: 'hi' })).body).toMatchObject({ engine: 'opencode', model: MODEL });
  expect(await read(base)).toEqual({ engine: 'claude' });
  discover.mockRestore();
});

test('the default access is saved in settings, and a chat without one starts on it', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const models = async () => (await (await fetch(base + '/api/models')).json()) as Models;
  // Ask first until changed.
  expect((await models()).defaultAccess).toBe('ask');
  const res = await post('/api/settings', { defaultAccess: 'full' });
  expect(res.body.defaultAccess).toBe('full');
  // Saving one default leaves the other alone.
  expect(res.body.default).toBe(DEFAULT_MODEL);
  expect((await models()).defaultAccess).toBe('full');
  expect((await post('/api/settings', { defaultAccess: 'root' })).status).toBe(400);
  const plain = await post('/api/chats', { text: 'hi', files: [], model: MODEL });
  expect(plain.body.access).toBe('full');
  expect(fake.calls.create[0].permissions).toEqual(rulesOf('full', '.acobot/bots/acobot/MEMORY.md'));
  // An access sent with the chat is used instead, so a bad one is refused.
  expect((await post('/api/chats', { text: 'hi', files: [], access: 'root' })).status).toBe(400);
});

test('a new chat uses the model picked for it, and switching later tells OpenCode and says so in the chat', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const body = { text: 'hi', files: [], access: 'ask', model: 'opencode/big-pickle' };
  const { body: chat } = await post('/api/chats', body);
  expect(chat.model).toBe('opencode/big-pickle');
  expect(fake.calls.create[0].model).toEqual({ providerID: 'opencode', id: 'big-pickle' });
  await b.open(chat.id);
  const res = await post(`/api/chats/${chat.id}/model`, { model: 'opencode-go/glm-5.3' });
  expect(res.body.model).toBe('opencode-go/glm-5.3');
  expect(fake.calls.switchModel[0]).toEqual({
    sessionID: fake.sessionId(),
    model: { providerID: 'opencode-go', id: 'glm-5.3' },
  });
  await until(() => b.chats.get(chat.id)?.model === 'opencode-go/glm-5.3');
  await until(() => [...b.items.values()].some((i) => i.kind === 'notice' && i.text === 'Switched to GLM-5.3'));
  expect((await post(`/api/chats/${chat.id}/model`, { model: 'openai/gpt-6-sol' })).status).toBe(400);
  expect((await post('/api/chats/nope/model', { model: 'opencode-go/glm-5.3' })).status).toBe(404);
});

test('a new chat starts on a reasoning level its model has, and only such a level can be picked', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  // The level goes to OpenCode, stays on the chat, and reaches browsers.
  const { body: chat } = await post('/api/chats', {
    text: 'hi',
    files: [],
    access: 'ask',
    model: 'opencode-go/glm-5.3',
    reasoning: 'high',
  });
  expect(chat.reasoning).toBe('high');
  expect(fake.calls.create[0].model).toEqual({ providerID: 'opencode-go', id: 'glm-5.3', variant: 'high' });
  await until(() => b.chats.get(chat.id)?.reasoning === 'high');
  // Without one the model's own default is used.
  const other = fakeOpencode('chat');
  const { post: post2 } = await boot(other.oc);
  const { body: plain } = await post2('/api/chats', { text: 'hi', files: [], access: 'ask', model: MODEL });
  expect(plain.reasoning).toBe('');
  expect(other.calls.create[0].model).toEqual({ providerID: 'opencode-go', id: 'kimi-k3.1-pro' });
  // A level the model does not have, or any level for a model without them, is refused.
  const bad = { text: 'hi', files: [], access: 'ask', model: 'opencode-go/glm-5.3', reasoning: 'medium' };
  expect((await post('/api/chats', bad)).status).toBe(400);
  expect((await post('/api/chats', { ...bad, model: 'opencode/big-pickle', reasoning: 'high' })).status).toBe(400);
});

test('a chat can switch its reasoning level, and the transcript says so', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', {
    text: 'hi',
    files: [],
    access: 'ask',
    model: 'opencode-go/glm-5.3',
    reasoning: 'low',
  });
  await b.open(chat.id);
  const res = await post(`/api/chats/${chat.id}/reasoning`, { reasoning: 'max' });
  expect(res.body).toMatchObject({ model: 'opencode-go/glm-5.3', reasoning: 'max' });
  expect(fake.calls.switchModel[0]).toEqual({
    sessionID: fake.sessionId(),
    model: { providerID: 'opencode-go', id: 'glm-5.3', variant: 'max' },
  });
  await until(() => b.chats.get(chat.id)?.reasoning === 'max');
  await until(() => [...b.items.values()].some((i) => i.kind === 'notice' && i.text === 'Reasoning: Max'));
  // Back to the model's own default: no variant is sent at all.
  const cleared = await post(`/api/chats/${chat.id}/reasoning`, { reasoning: '' });
  expect(cleared.body.reasoning).toBe('');
  expect(fake.calls.switchModel[1]).toEqual({
    sessionID: fake.sessionId(),
    model: { providerID: 'opencode-go', id: 'glm-5.3' },
  });
  await until(() => [...b.items.values()].some((i) => i.kind === 'notice' && i.text === 'Reasoning: Default'));
  // Only a level of the chat's own model is allowed.
  expect((await post(`/api/chats/${chat.id}/reasoning`, { reasoning: 'medium' })).status).toBe(400);
  expect((await post(`/api/chats/${chat.id}/reasoning`, { reasoning: 3 })).status).toBe(400);
  expect((await post('/api/chats/nope/reasoning', { reasoning: 'high' })).status).toBe(404);
});

test('switching model keeps a reasoning level the new model has, and drops one it does not', async () => {
  const fake = fakeOpencode('chat');
  const { post } = await boot(fake.oc);
  const { body: chat } = await post('/api/chats', {
    text: 'hi',
    files: [],
    access: 'ask',
    model: 'opencode-go/gemini-4-argon',
    reasoning: 'medium',
  });
  // Flint 40B Free has medium too.
  const kept = await post(`/api/chats/${chat.id}/model`, { model: 'opencode/flint-40b-free' });
  expect(kept.body).toMatchObject({ model: 'opencode/flint-40b-free', reasoning: 'medium' });
  expect(fake.calls.switchModel[0].model).toEqual({ providerID: 'opencode', id: 'flint-40b-free', variant: 'medium' });
  // Kimi K3 has only max, so the level goes back to the model's own default.
  const dropped = await post(`/api/chats/${chat.id}/model`, { model: 'opencode-go/kimi-k3' });
  expect(dropped.body).toMatchObject({ model: 'opencode-go/kimi-k3', reasoning: '' });
  expect(fake.calls.switchModel[1].model).toEqual({ providerID: 'opencode-go', id: 'kimi-k3' });
});

test('a new chat gets a title written by its own model from its first message', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  // The first line stands in until the title is written. Quotes and extra lines from the model are dropped.
  expect(chat.title).toBe('say hi');
  await until(() => b.chats.get(chat.id)?.title === 'Saying Hi');
  expect(fake.calls.generate).toHaveLength(1);
  expect(fake.calls.generate[0].model).toEqual({ providerID: 'opencode-go', id: 'kimi-k3.1-pro' });
  expect(fake.calls.generate[0].prompt).toContain('User: say hi');
});

test('a title still gets written when OpenCode has unloaded its models', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  // What OpenCode answers until the models are back, which this first call starts.
  fake.titleReply(Object.assign(new Error(`Model not found: ${MODEL}`), { _tag: 'ModelNotFoundError' }));
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  await until(() => fake.calls.generate?.length === 1);
  fake.titleReply('# "Saying Hi"');
  await until(() => b.chats.get(chat.id)?.title === 'Saying Hi');
  expect(fake.calls.generate).toHaveLength(2);
});

test('renaming a chat updates other clients and wins over a late generated title', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  const before = b.chats.get(chat.id)!;
  const path = `/api/chats/${chat.id}/rename`;
  for (const title of ['  ', 'two\nlines', 'a'.repeat(71), 42]) expect((await post(path, { title })).status).toBe(400);
  expect((await post('/api/chats/missing/rename', { title: 'Test' })).status).toBe(404);
  let finish!: (title: string) => void;
  fake.titleReply(new Promise<string>((resolve) => (finish = resolve)));
  const generation = post(`/api/chats/${chat.id}/title`, {});
  await until(() => fake.calls.generate.length === 2);
  const title = 'Build #42 — Ready.';
  expect((await post(path, { title: `  ${title} ` })).body).toEqual({ ...before, title });
  finish('Late suggestion');
  expect((await generation).body.title).toBe(title);
  await until(() => b.chats.get(chat.id)?.title === title);
  const reopened = await browser(base);
  await until(() => reopened.chats.get(chat.id)?.title === title);
  expect(fake.calls.generate).toHaveLength(2);
});

test('OpenCode can rename this chat or another accessible chat without sending a message', async () => {
  const fake = fakeOpencode('chat');
  const { post, server } = await boot(fake.oc);
  const create = (access: Chat['access']) => post('/api/chats', { text: 'say hi', files: [], access, model: MODEL });
  const { body: a } = await create('ask');
  const first = fake.sessionId();
  const { body: b } = await create('full');
  const second = fake.sessionId();
  const rename = (session: string, title: string, chat?: string) =>
    fake.useTool('rename_chat', { title, chat }, session);
  expect(await rename(first, 'My chat')).toEqual({ chat: a.id, title: 'My chat' });
  await expect(rename(first, 'Blocked', b.id)).rejects.toThrow(/full access/i);
  await expect(rename(first, ' ')).rejects.toThrow(/title/i);
  await expect(rename('unknown', 'Blocked')).rejects.toThrow(/chat/i);
  await rename(second, 'Build logs', a.id);
  expect(server.runner.chat(a.id)?.title).toBe('Build logs');
  expect(fake.calls.prompt).toHaveLength(2);
});

test('OpenCode can delete another accessible chat, even a busy one, but not its own', async () => {
  const fake = fakeOpencode('ask-allow');
  const { base, post, server, db } = await boot(fake.oc);
  const b = await browser(base);
  const create = (access: Chat['access']) =>
    post('/api/chats', { text: 'make a note', files: [], access, model: MODEL });
  // Only the first chat plays the recording, so it is the one left waiting on an approval.
  const { body: busy } = await create('ask');
  await until(() => b.chats.get(busy.id)?.status === 'needs');
  const { body: a } = await create('ask');
  const first = fake.sessionId();
  const { body: full } = await create('full');
  const remove = (session: string, chat?: string) => fake.useTool('delete_chat', { chat }, session);
  await expect(remove(first, full.id)).rejects.toThrow(/full access/i);
  await expect(remove(first, a.id)).rejects.toThrow(/cannot delete itself/);
  await expect(remove(first, 'gone')).rejects.toThrow(/not found/i);
  expect(await remove(first, busy.id)).toEqual({ chat: busy.id, deleted: true });
  await until(() => !b.chats.has(busy.id));
  expect(server.runner.chat(busy.id)).toBeUndefined();
  expect(loadItems(db, busy.id)).toEqual([]);
  expect(server.runner.chat(full.id)).toBeDefined();
});

test('Regenerate title uses the first 5 messages and intervening tool calls without output', async () => {
  const fake = fakeOpencode('chat');
  const { base, post, db } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle' && b.chats.get(chat.id)?.title === 'Saying Hi');
  // The recording holds 2 messages. Only tools before the fifth belong in the prompt.
  let at = loadItems(db, chat.id).at(-1)!.at;
  saveItem(db, chat.id, { id: 'n', at: ++at, kind: 'notice', text: 'Switched to GLM-5.3' });
  const tool = { kind: 'tool', name: 'shell', state: 'done', output: 'private results' } as const;
  saveItem(db, chat.id, { ...tool, id: 'early', at: ++at, detail: 'git status' });
  for (let i = 3; i <= 6; i++)
    saveItem(db, chat.id, {
      id: `m${i}`,
      at: ++at,
      kind: 'message',
      by: i % 2 ? 'user' : 'bot',
      text: `msg ${i}`,
    });
  saveItem(db, chat.id, { ...tool, id: 'late', at: ++at, detail: 'git push' });
  fake.titleReply('Counting Messages');
  const res = await post(`/api/chats/${chat.id}/title`, {});
  expect(res.body.title).toBe('Counting Messages');
  await until(() => b.chats.get(chat.id)?.title === 'Counting Messages');
  const prompt: string = fake.calls.generate.at(-1).prompt;
  expect(prompt.match(/^(User|Assistant): /gm)).toHaveLength(5);
  expect(prompt).toContain('Tool: shell git status\n\nUser: msg 3');
  expect(prompt).not.toContain('private results');
  expect(prompt).not.toContain('git push');
  expect(prompt).toContain('User: msg 5');
  expect(prompt).not.toContain('msg 6');
  expect(prompt).not.toContain('Switched');
  expect((await post('/api/chats/nope/title', {})).status).toBe(404);
  // A chat from before models could be picked has none, so OpenCode's default writes its title.
  db.update(chats).set({ model: '' }).where(eq(chats.id, chat.id)).run();
  await post(`/api/chats/${chat.id}/title`, {});
  expect(fake.calls.generate.at(-1).model).toBeUndefined();
});

test('when no title can be written the chat keeps its first line', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  fake.titleReply(new Error('Out of credits'));
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle' && fake.calls.generate?.length === 1);
  expect(b.chats.get(chat.id)?.title).toBe('say hi');
  const res = await post(`/api/chats/${chat.id}/title`, {});
  expect(res).toEqual({ status: 502, body: { error: 'Out of credits' } });
  // A blank answer changes nothing either.
  fake.titleReply('  \n');
  expect((await post(`/api/chats/${chat.id}/title`, {})).body.title).toBe('say hi');
});

test("what / suggests is acobot's commands, then the skills OpenCode finds from home, without their contents", async () => {
  const fake = fakeOpencode('chat');
  const { base, home } = await boot(fake.oc);
  const list = (await (await fetch(base + '/api/commands')).json()) as Command[];
  expect(list.filter((c) => !c.skill).map((c) => c.name)).toEqual(['compact']);
  expect(list.filter((c) => c.skill).map((c) => c.name)).toEqual(
    SKILLS.map((s) => s.id).sort((a, b) => a.localeCompare(b)),
  );
  expect(list.find((c) => c.name === 'concise-mode')).toEqual({
    name: 'concise-mode',
    description: SKILLS.find((s) => s.id === 'concise-mode')!.description,
    skill: true,
  });
  // Asked once right away, so OpenCode has them ready, then for the request.
  expect(fake.calls.skills).toEqual([{ location: { directory: home } }, { location: { directory: home } }]);
});

test('while OpenCode is away, / still suggests the list it last found', async () => {
  const fake = fakeOpencode('chat');
  const { base, server } = await boot(fake.oc);
  const found = (await (await fetch(base + '/api/commands')).json()) as Command[];
  expect(found.map((c) => c.name)).toContain('concise-mode');
  // OpenCode goes away, as it does when it restarts: the runner has nothing to ask.
  server.runner.detach();
  const res = await fetch(base + '/api/commands');
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(found);
});

test('before the skills were ever found, / suggests the command acobot runs itself', async () => {
  // OpenCode is still starting, so nothing has been found yet.
  const { base } = await boot(fakeOpencode('chat').oc, openDb(':memory:'), false);
  const res = await fetch(base + '/api/commands');
  expect(res.status).toBe(200);
  expect((await res.json()) as Command[]).toEqual([{ name: 'compact', description: expect.any(String), skill: false }]);
});

test('a skill added or removed is in the next answer, not a list from before', async () => {
  const fake = fakeOpencode('chat');
  const { base } = await boot(fake.oc);
  await fetch(base + '/api/commands');
  fake.skills([...SKILLS, { id: 'just-added', description: 'Written a moment ago.' }]);
  const added = (await (await fetch(base + '/api/commands')).json()) as Command[];
  expect(added.find((c) => c.name === 'just-added')).toEqual({
    name: 'just-added',
    description: 'Written a moment ago.',
    skill: true,
  });
  fake.skills(SKILLS.filter((s) => s.id !== 'concise-mode'));
  const removed = (await (await fetch(base + '/api/commands')).json()) as Command[];
  expect(removed.map((c) => c.name)).not.toContain('concise-mode');
});

test('a skill picked with /name is loaded by OpenCode for that turn', async () => {
  const fake = fakeOpencode('skill');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const sent = recording('skill').find((line) => line._do === 'prompt');
  const { body: chat } = await post('/api/chats', { text: sent.text, files: [], access: 'full', model: MODEL });
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  // The same as what made a real OpenCode load the skill.
  expect(fake.calls.prompt[0]).toMatchObject({ text: sent.text, skills: sent.skills });
  expect(kinds(b.items)).toEqual(['message', 'message']);
});

test('only a /name that starts a word and names a skill counts, once each', () => {
  const ids = new Set(['concise-mode', 'caveman']);
  const names = (text: string) => skillsIn(text, ids).map((s) => s.mention.text);
  expect(names('/caveman then /concise-mode please, /caveman again')).toEqual(['/caveman', '/concise-mode']);
  expect(skillsIn('be short /caveman', ids)).toEqual([
    { id: 'caveman', mention: { start: 9, end: 17, text: '/caveman' } },
  ]);
  expect(names('line one\n/caveman')).toEqual(['/caveman']);
  for (const text of ['src/caveman', 'see https://x.com/caveman', '/usr/bin', '/caveman, ok', '/nope', 'no slash'])
    expect(names(text), text).toEqual([]);
});

test('/compact on its own sums up the chat instead of sending a message', async () => {
  const fake = fakeOpencode('compact');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const first = recording('compact').find((line) => line._do === 'prompt').text;
  const { body: chat } = await post('/api/chats', { text: first, files: [], access: 'full', model: MODEL });
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect(b.chats.get(chat.id)?.contextUsed).toBe(14877);
  expect((await post(`/api/chats/${chat.id}/messages`, { text: '/compact', files: [] })).status).toBe(200);
  await until(() => kinds(b.items).includes('notice') && b.chats.get(chat.id)?.status === 'idle');
  // The summary replaced what the window held, so the old number means nothing until the next call says.
  expect(b.chats.get(chat.id)?.contextUsed).toBe(null);
  expect(fake.calls.compact).toEqual([{ sessionID: fake.sessionId() }]);
  expect(fake.calls.prompt).toHaveLength(1);
  expect(kinds(b.items)).toEqual(['message', 'message', 'message', 'notice']);
});

test('the built app is checked with the server on each open, except build-named files in assets/', async () => {
  const web = mkdtempSync(join(WORK + '-web-'));
  closers.push(() => rmSync(web, { recursive: true, force: true }));
  mkdirSync(join(web, 'assets'));
  writeFileSync(join(web, 'index.html'), '<!doctype html>');
  writeFileSync(join(web, 'manifest.webmanifest'), '{}');
  writeFileSync(join(web, 'assets', 'index-abc123.js'), '');
  const server = await startServer(0, {
    db: openDb(':memory:'),
    home: web,
    uploads: web,
    artifacts: web,
    bots: web,
    models: web,
    push: join(web, 'push.json'),
    web,
  });
  closers.push(server.close);
  const cache = async (path: string) => {
    const res = await fetch(`http://127.0.0.1:${server.port}${path}`);
    expect(res.status).toBe(200);
    return res.headers.get('cache-control');
  };
  expect(await cache('/')).toBe('no-cache');
  expect(await cache('/chat/some-id')).toBe('no-cache');
  expect(await cache('/manifest.webmanifest')).toBe('no-cache');
  expect(await cache('/assets/index-abc123.js')).toBeNull();
});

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

test('automations from before cron keep their time and days', () => {
  const dir = mkdtempSync(join(WORK + '-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const before = join(dir, 'drizzle');
  cpSync(fileURLToPath(new URL('../drizzle', import.meta.url)), before, { recursive: true });
  const journal = join(before, 'meta', '_journal.json');
  const all = JSON.parse(readFileSync(journal, 'utf8'));
  writeFileSync(
    journal,
    JSON.stringify({ ...all, entries: all.entries.filter((e: { tag: string }) => e.tag < '0015') }),
  );
  const file = join(dir, 'old.db');
  const sqlite = new Database(file);
  migrate(drizzle(sqlite), { migrationsFolder: before });
  sqlite.exec("INSERT INTO bots (id, name, prompt, created_at) VALUES ('acobot', 'acobot', '', 0)");
  const add = sqlite.prepare(
    `INSERT INTO automations (id, name, text, bot_id, model, access, time, days, "on", created_at)
    VALUES (?, 'Digest', 'sum up', 'acobot', 'x/y', 'full', ?, ?, 1, 0)`,
  );
  add.run('weekdays', '09:05', '[0,1,2,3,4]');
  add.run('weekend', '23:30', '[5,6]');
  sqlite.close();
  const rows = openDb(file).select().from(automations).all();
  expect(rows.map((row) => [row.id, row.cron])).toEqual([
    ['weekdays', '5 9 * * 1,2,3,4,5'],
    ['weekend', '30 23 * * 6,0'],
  ]);
});

// Made-up memory shaped like a real one: how to work in GLOBAL.md, an area file that points at narrower project files.
const TREE: Memory = {
  'ACME.md':
    '- Acme repositories live under acme-co.\n- For Rocket work, read ROCKET.md.\n- For Anvil work, read ANVIL.md.\n',
  'ANVIL.md': '- Anvil runs on Postgres.\n',
  'GLOBAL.md': '- Use short, plain words.\n- For Acme work, read ACME.md.\n- For personal projects, read HOME.md.\n',
  'HOME.md': '- Personal code is on GitHub.\n',
  'ROCKET.md': '- Rocket ships on Fridays.\n',
};
const writeMemory = (dir: string, memory: Memory) => {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(memory)) writeFileSync(join(dir, name), text);
};
const readMemory = (dir: string): Memory =>
  Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name) => [name, readFileSync(join(dir, name), 'utf8')]),
  );
const reply = (memory: Memory) =>
  Object.entries(memory)
    .map(([name, text]) => `<file name="${name}">\n${text}</file>`)
    .join('\n');

test('daily memory uses the saved model once per day and backs up each changed folder separately', async () => {
  const fake = fakeOpencode('chat');
  const { server, base, post, bots } = await boot(fake.oc);
  const path = '/api/settings/memory';
  const read = () => fetch(base + path).then((r) => r.json());
  expect(await read()).toMatchObject({ on: false, zone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  const schedule = { on: true, engine: 'opencode', model: 'opencode/big-pickle', time: '03:00' };
  expect((await post(path, { ...schedule, time: '24:00' })).status).toBe(400);
  expect((await post(path, { ...schedule, model: 'unknown' })).status).toBe(400);
  const { body } = await post(path, schedule);
  expect(await read()).toMatchObject(schedule);
  expect(new Date(body.nextAt).getHours()).toBe(3);
  await post('/api/bots', { name: 'Empty', prompt: 'Help' });
  const dirs = ['acobot', 'coding-agent'].map((id) => {
    writeMemory(join(bots, id, 'memories'), { 'GLOBAL.md': `${id} twice` });
    return join(bots, id, 'memories');
  });
  const run = vi
    .spyOn(server.runner, 'consolidate')
    .mockImplementation(async (_, __, memory) => ({ 'GLOBAL.md': memory['GLOBAL.md'].replace(' twice', '\n') }));
  await server.memory.tick(body.nextAt - 1);
  expect(run).not.toHaveBeenCalled();
  await server.memory.tick(body.nextAt + 1000);
  await server.memory.tick(body.nextAt + 2000);
  expect(run).toHaveBeenCalledTimes(2);
  for (const dir of dirs) {
    const id = readMemory(dir)['GLOBAL.md'].trim();
    expect(dir).toBe(join(bots, id, 'memories'));
    expect(run).toHaveBeenCalledWith(schedule.engine, schedule.model, { 'GLOBAL.md': `${id} twice` }, []);
    expect(readMemory(dir + '.bak')).toEqual({ 'GLOBAL.md': `${id} twice` });
  }
  // A chat that writes while the model works wins: nothing is saved over it.
  run.mockImplementation(async (_, __, memory) => {
    writeFileSync(join(bots, memory['GLOBAL.md'].trim(), 'memories', 'GLOBAL.md'), 'newer');
    return { ...memory, 'GLOBAL.md': 'stale\n' };
  });
  await server.memory.tick(body.nextAt + 26 * 3600000);
  for (const dir of dirs) expect(readMemory(dir)).toEqual({ 'GLOBAL.md': 'newer' });
  await post(path, { ...schedule, on: false });
  await server.memory.tick(body.nextAt + 50 * 3600000);
  expect(run).toHaveBeenCalledTimes(4);
});

test('daily memory restores the chosen Claude model and continues after a failed cleanup', async ({
  onTestFinished,
}) => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  vi.spyOn(claude, 'discoverClaude').mockResolvedValue({
    commands: [],
    models: ['sonnet', 'haiku'].map((id) => ({ id, name: id, group: 'Claude Code', levels: [], context: 200000 })),
  });
  const generate = vi
    .spyOn(claude, 'claudeText')
    .mockResolvedValueOnce('invalid')
    .mockResolvedValueOnce('<file name="GLOBAL.md">clean</file>');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const fake = fakeOpencode('chat');
  const { post, db } = await boot(fake.oc);
  const path = '/api/settings/memory';
  const schedule = { on: true, engine: 'claude', model: 'haiku', time: '22:45' };
  expect((await post(path, schedule)).status).toBe(200);
  const { base, server, bots } = await boot(fake.oc, db);
  const read = async (query = '') => (await (await fetch(base + path + query)).json()) as MemorySettings;
  const preview = await read('?time=03:00');
  expect(new Date(preview.nextAt).getHours()).toBe(3);
  const saved = await read();
  expect(saved).toMatchObject(schedule);
  const dirs = ['acobot', 'coding-agent'].map((id) => {
    writeMemory(join(bots, id, 'memories'), { 'GLOBAL.md': 'original' });
    return join(bots, id, 'memories');
  });
  await server.memory.tick(saved.nextAt);
  expect(log).toHaveBeenCalledOnce();
  expect(generate.mock.calls.map(([model]) => model)).toEqual(['haiku', 'haiku']);
  expect(dirs.map((dir) => readMemory(dir)['GLOBAL.md']).sort()).toEqual(['clean\n', 'original']);
});

test('consolidation sorts the memory into files and saves them straight away, keeping the old folder', async () => {
  const fake = fakeOpencode('chat');
  const { post, bots, db } = await boot(fake.oc);
  setSetting(db, 'defaultModel', MODEL);
  const path = '/api/bots/acobot/memory';
  const consolidate = () => post(path, { engine: 'opencode' });
  expect((await consolidate()).body).toEqual({ files: [], changed: false });
  expect(fake.calls.generate).toBeUndefined();
  const dir = join(bots, 'acobot', 'memories');
  // Everything in one file, a project fact among the ways of working, and a file nothing points to any more.
  const before: Memory = {
    'GLOBAL.md': '- Prefers short answers.\n- Keep replies brief.\n- Acme repositories live under acme-co.\n',
    'NOTES.md': '- Rocket ships on Fridays.\n',
  };
  writeMemory(dir, before);
  const after: Memory = {
    'ACME.md': '- Repositories live under acme-co.\n- For Rocket work, read ROCKET.md.\n',
    'GLOBAL.md': '- Prefers short answers.\n- For Acme work, read ACME.md.\n',
    'ROCKET.md': '- Ships on Fridays.\n',
  };
  fake.titleReply(reply(after));
  expect((await consolidate()).body).toEqual({ files: ['ACME.md', 'GLOBAL.md', 'ROCKET.md'], changed: true });
  expect(fake.calls.generate).toHaveLength(1);
  expect(fake.calls.generate[0]).toMatchObject({
    prompt: expect.stringContaining('<file name="NOTES.md">\n- Rocket ships on Fridays.\n</file>'),
    model: { providerID: 'opencode-go' },
  });
  expect(fake.calls.generate[0].prompt).toContain('20 lines or fewer');
  expect(fake.calls.create).toBeUndefined();
  expect(readMemory(dir)).toEqual(after);
  expect(readMemory(dir + '.bak')).toEqual(before);
  // The same files again change nothing.
  expect((await consolidate()).body).toEqual({ files: ['ACME.md', 'GLOBAL.md', 'ROCKET.md'], changed: false });
  expect(readMemory(dir + '.bak')).toEqual(before);

  // Replies that break the rules are refused and the files stay as they are.
  const long = Array.from({ length: 21 }, (_, i) => `- Fact ${i}.`).join('\n') + '\n';
  for (const broken of [
    'Please share the file.',
    reply({ 'ACME.md': after['ACME.md'] }),
    reply({ ...after, 'ACME.md': long }),
    reply({ ...after, 'LOST.md': '- Never read.\n' }),
    reply({ 'ACME.md': after['ACME.md'], 'GLOBAL.md': after['GLOBAL.md'] }),
    reply({ ...after, '../GLOBAL.md': '- Outside.\n' }),
    reply(after) + '\n' + reply({ 'GLOBAL.md': '- Twice.\n' }),
  ]) {
    fake.titleReply(broken);
    expect((await consolidate()).status).toBe(502);
    expect(readMemory(dir)).toEqual(after);
  }

  // A chat that writes while the model works wins.
  let finish!: (text: string) => void;
  fake.titleReply(new Promise<string>((resolve) => (finish = resolve)));
  const pending = consolidate();
  await until(() => fake.calls.generate.length === 10);
  writeFileSync(join(dir, 'GLOBAL.md'), after['GLOBAL.md'] + '- Uses Linux.\n');
  finish(reply({ 'GLOBAL.md': '- Prefers short answers.\n' }));
  expect((await pending).status).toBe(409);
  expect(readMemory(dir)['GLOBAL.md']).toBe(after['GLOBAL.md'] + '- Uses Linux.\n');
});

// The consolidation requests among everything the fake model was asked.
const sorts = (fake: ReturnType<typeof fakeOpencode>) =>
  (fake.calls.generate ?? []).filter((call: any) => call.prompt.includes('Reorganize these memory files'));

test('an old MEMORY.md stays out of every chat until it is sorted, through no model, a failure, a restart and late writes', async ({
  onTestFinished,
}) => {
  const fake = fakeOpencode('chat');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const home = mkdtempSync(join(WORK + '-'));
  closers.push(() => rmSync(home, { recursive: true, force: true }));
  const bots = join(home, '.acobot', 'bots');
  const legacy = '- Prefers short answers.\n- Acme repositories live under acme-co.\n- Rocket ships on Fridays.\n';
  const old = join(bots, 'acobot', 'MEMORY.md');
  const done = old + '.migrated';
  mkdirSync(join(bots, 'acobot'), { recursive: true });
  writeFileSync(old, legacy);
  const db = openDb(':memory:');
  setSetting(db, 'defaultModel', MODEL);
  const start = async () => {
    const server = await startServer(0, {
      db,
      home,
      uploads: join(home, 'up'),
      artifacts: join(home, 'art'),
      bots,
      models: join(home, 'm'),
      push: join(home, 'push.json'),
    });
    closers.push(server.close);
    // Claude Code and Codex are not on this machine, so OpenCode is the only way to a model.
    const models = server.runner.models;
    vi.spyOn(server.runner, 'models').mockImplementation((engine = 'opencode') =>
      engine === 'opencode' ? models(engine) : Promise.resolve({ models: [], default: '', defaultAccess: 'ask' }),
    );
    return server;
  };
  const dir = join(bots, 'acobot', 'memories');

  // OpenCode is still starting, so there is no model yet. Nothing moves, also across a restart.
  let server = await start();
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(0);
  expect(existsSync(dir)).toBe(false);
  server.close();
  server = await start();
  server.runner.attach(fake.oc);

  // A chat can start before the sort, with an empty GLOBAL.md and none of the old lines.
  const res = await fetch(`http://127.0.0.1:${server.port}/api/chats`, {
    method: 'POST',
    body: JSON.stringify({ text: 'hi', files: [], access: 'ask', model: MODEL }),
  });
  expect(res.status).toBe(200);
  const brief: string = fake.calls.instructions.find((call) => call.key === 'acobot.bot')!.value;
  expect(brief).toContain('<memory>\n\n</memory>');
  for (const line of legacy.trimEnd().split('\n')) expect(brief).not.toContain(line);

  // The model breaks the rules: nothing is saved and the lines keep waiting.
  fake.titleReply('Please share the file.');
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(1);
  expect(sorts(fake)[0].prompt).toContain(`Sort each one into the files:\n${legacy.trimEnd()}`);
  expect(readMemory(dir)).toEqual({ 'GLOBAL.md': '' });
  expect(existsSync(done)).toBe(false);

  // The next check sorts them. The old file stays as it was.
  const after: Memory = {
    'ACME.md': '- Repositories live under acme-co.\n- For Rocket work, read ROCKET.md.\n',
    'GLOBAL.md': '- Prefers short answers.\n- For Acme work, read ACME.md.\n',
    'ROCKET.md': '- Ships on Fridays.\n',
  };
  fake.titleReply(reply(after));
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(2);
  expect(readMemory(dir)).toEqual(after);
  expect(readFileSync(done, 'utf8')).toBe(legacy);
  expect(readFileSync(old, 'utf8')).toBe(legacy);
  // Once only, also after a restart.
  await server.memory.tick(Date.now());
  server.close();
  server = await start();
  server.runner.attach(fake.oc);
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(2);

  // A chat started before the change writes the old file, maybe with only its new line. Only that line is sorted.
  writeFileSync(old, '- Anvil runs on Postgres.\n');
  const sorted = { ...after, 'ACME.md': after['ACME.md'] + '- Anvil runs on Postgres.\n' };
  fake.titleReply(reply(sorted));
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(3);
  expect(sorts(fake)[2].prompt.split('Sort each one into the files:\n')[1]).toBe('- Anvil runs on Postgres.');
  expect(readMemory(dir)).toEqual(sorted);
  expect(readFileSync(done, 'utf8')).toBe(legacy + '- Anvil runs on Postgres.\n');
  // The whole file written again holds nothing new.
  writeFileSync(old, legacy + '- Anvil runs on Postgres.\n');
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(3);
});

test('a memory file a chat made too long shows only 20 lines in new chats, loses nothing, and is sorted next', async () => {
  const fake = fakeOpencode('chat');
  const { post, bots, db, server } = await boot(fake.oc);
  setSetting(db, 'defaultModel', MODEL);
  const dir = join(bots, 'acobot', 'memories');
  const facts = Array.from({ length: 22 }, (_, i) => `- Preference ${i}.`);
  // 23 lines: a blank line counts too.
  const long = [...facts.slice(0, 10), '', ...facts.slice(10)].join('\n') + '\n';
  writeMemory(dir, { 'GLOBAL.md': long });
  await post('/api/chats', { text: 'hi', files: [], access: 'ask', model: MODEL });
  const brief: string = fake.calls.instructions.find((call) => call.key === 'acobot.bot')!.value;
  expect(brief).toContain(`<memory>\n${long.split('\n').slice(0, 20).join('\n')}\n</memory>`);
  expect(brief).not.toContain('- Preference 19.');
  expect(brief).toContain('GLOBAL.md has 23 lines, more than the 20 shown. Read the rest from the file');
  expect(readMemory(dir)).toEqual({ 'GLOBAL.md': long });

  // A reply with 21 lines, one of them blank, is refused.
  fake.titleReply(reply({ 'GLOBAL.md': [...facts.slice(0, 10), '', ...facts.slice(10, 20)].join('\n') + '\n' }));
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(1);
  expect(readMemory(dir)).toEqual({ 'GLOBAL.md': long });
  // Exactly 20, blank included, is fine.
  const sorted: Memory = {
    'GLOBAL.md':
      [...facts.slice(0, 10), '', ...facts.slice(10, 18), '- For other preferences, read MORE.md.'].join('\n') + '\n',
    'MORE.md': facts.slice(18).join('\n') + '\n',
  };
  fake.titleReply(reply(sorted));
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(2);
  expect(readMemory(dir)).toEqual(sorted);
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(2);
});

test('a file one blank line over the limit is saved tidied, and tidy unchanged files are not swapped again', async () => {
  const fake = fakeOpencode('chat');
  const { post, bots, db, server } = await boot(fake.oc);
  setSetting(db, 'defaultModel', MODEL);
  const dir = join(bots, 'acobot', 'memories');
  const global =
    Array.from({ length: 19 }, (_, i) => `- Preference ${i}.\n`).join('') + '- For Acme work, read ACME.md.\n';
  const acme = '- Acme repositories live under acme-co.\n';
  // 20 lines that each end in a newline, then one more newline: 21 lines. The project file ends the same way.
  const before: Memory = { 'ACME.md': acme + '\n', 'GLOBAL.md': global + '\n' };
  writeMemory(dir, before);
  // The model returns the same lines. Only the blank line at the end is gone.
  fake.titleReply(reply({ 'ACME.md': acme, 'GLOBAL.md': global }));
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(1);
  expect(readMemory(dir)).toEqual({ 'ACME.md': acme, 'GLOBAL.md': global });
  expect(readMemory(dir + '.bak')).toEqual(before);
  // Within the limit now, so the next check leaves it alone.
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(1);
  // The same reply for tidy files changes nothing: no swap, so memories.bak still holds the version from before.
  expect((await post('/api/bots/acobot/memory', { engine: 'opencode' })).body).toEqual({
    files: ['ACME.md', 'GLOBAL.md'],
    changed: false,
  });
  expect(sorts(fake)).toHaveLength(2);
  expect(readMemory(dir + '.bak')).toEqual(before);
});

test('a chat starts with its bot and only GLOBAL.md, and saves memory through save_memory, only its own', async () => {
  const fake = fakeOpencode('chat');
  const { post, bots } = await boot(fake.oc);
  const { body: coder } = await post('/api/bots', { name: 'Coder', prompt: 'You write code.' });
  const memory = join(bots, coder.id, 'memories');
  writeMemory(memory, TREE);

  const { body: chat } = await post('/api/chats', {
    text: 'hi',
    files: [],
    access: 'ask',
    model: MODEL,
    botId: coder.id,
  });
  expect(chat.botId).toBe(coder.id);
  const brief: string = fake.calls.instructions[0].value;
  expect(brief.startsWith('You write code.')).toBe(true);
  expect(brief).toContain(`Your memory is the folder ${memory}.`);
  // How to find the other files, and how to keep them.
  expect(brief).toContain('read that file from the folder before you act');
  expect(brief).toContain('20 lines or fewer');
  // And how to look further back than its memory.
  expect(brief).toContain("acobot's search_chats tool");
  // GLOBAL.md comes last, so the part before it stays the same from chat to chat. The other files are not in it.
  expect(brief.trimEnd().endsWith(`<memory>\n${TREE['GLOBAL.md']}</memory>`)).toBe(true);
  for (const name of ['ACME.md', 'ANVIL.md', 'HOME.md', 'ROCKET.md'])
    expect(brief).not.toContain(TREE[name].split('\n')[0]);
  expect(brief).toContain("acobot's save_memory tool");
  // Ask first, but the bot may write its old single file, which acobot sorts; the folder goes through save_memory.
  expect(fake.calls.create[0].permissions).toEqual(rulesOf('ask', `.acobot/bots/${coder.id}/MEMORY.md`));
  expect(fake.calls.create[0].permissions.at(-1)).toEqual({
    action: 'edit',
    resource: `.acobot/bots/${coder.id}/MEMORY.md`,
    effect: 'allow',
  });

  // save_memory checks the name, the lines to remove and the line limit, blank lines included, before anything is saved.
  const session = fake.sessionId();
  const save = (file: string, remove: string[], add: string[], from = session) =>
    fake.useTool('save_memory', { file, remove, add }, from);
  const facts = (n: number) => Array.from({ length: n }, (_, i) => `- Rocket fact ${i}.`);
  // The file has 1 line; 9 + a blank + 10 more make 21.
  await expect(save('ROCKET.md', [], [...facts(9), '', ...facts(10)])).rejects.toThrow(
    'ROCKET.md would have 21 lines, more than 20. Nothing was saved.',
  );
  await expect(save('../GLOBAL.md', [], ['- Outside.'])).rejects.toThrow('no folder');
  await expect(save('A"B.md', [], ['- Odd.'])).rejects.toThrow('no folder');
  await expect(save('ROCKET.md', ['- Rocket ships on Mondays.'], ['- Rocket ships daily.'])).rejects.toThrow(
    'ROCKET.md has no line "- Rocket ships on Mondays.". Nothing was saved.',
  );
  expect(readMemory(memory)).toEqual(TREE);
  expect(await save('ROCKET.md', [], [...facts(8), '', ...facts(10)])).toBe('Saved ROCKET.md (20 lines).');
  expect(readFileSync(join(memory, 'ROCKET.md'), 'utf8')).toBe(
    ['- Rocket ships on Fridays.', ...facts(8), '', ...facts(10)].join('\n') + '\n',
  );
  // Two chats that each started from the same GLOBAL.md keep both their lines; a changed line stays in its place.
  await save('GLOBAL.md', [], ['- Answer in English.']);
  await save('GLOBAL.md', ['- Use short, plain words.'], ['- Use short, plain words, no jargon.']);
  expect(readFileSync(join(memory, 'GLOBAL.md'), 'utf8')).toBe(
    '- Use short, plain words, no jargon.\n- For Acme work, read ACME.md.\n- For personal projects, read HOME.md.\n- Answer in English.\n',
  );
  expect(await save('ANVIL.md', ['- Anvil runs on Postgres.'], [])).toBe('Removed ANVIL.md.');
  expect(existsSync(join(memory, 'ANVIL.md'))).toBe(false);

  // acobot gets its own folder, with an empty GLOBAL.md made on its first chat, and never sees the coder's.
  await post('/api/chats', { text: 'hi', files: [], access: 'ask', model: MODEL });
  const viewer = fake.calls.instructions.find((call) => call.key === 'acobot.viewer');
  expect(viewer).toMatchObject({
    key: 'acobot.viewer',
    value: expect.stringContaining('![Report](/absolute/path/report.html)'),
  });
  expect(viewer?.value).toContain('![Chart](/absolute/path/chart.png)');
  const plain: string = fake.calls.instructions.filter((call) => call.key === 'acobot.bot')[1].value;
  expect(plain.startsWith(DEFAULT_BOT.prompt)).toBe(true);
  expect(plain).toContain(join(bots, 'acobot', 'memories'));
  expect(plain).not.toContain('For Acme work');
  expect(readMemory(join(bots, 'acobot', 'memories'))).toEqual({ 'GLOBAL.md': '' });
  // Its save_memory writes there, not into the coder's folder.
  await save('GLOBAL.md', [], ['- Say hi first.'], fake.sessionId());
  expect(readMemory(join(bots, 'acobot', 'memories'))).toEqual({ 'GLOBAL.md': '- Say hi first.\n' });
  expect(readFileSync(join(memory, 'GLOBAL.md'), 'utf8')).not.toContain('Say hi');

  expect((await post('/api/chats', { text: 'hi', files: [], model: MODEL, botId: 'nope' })).status).toBe(400);
});

// An automation as the form sends it.
const AUTOMATION = {
  name: '',
  text: 'say hi\nand keep it short',
  botId: DEFAULT_BOT.id,
  model: MODEL,
  access: 'full',
  cron: '0 9 * * 1-5',
  on: true,
};

test('a bot manages automations visible in the app and the scheduler uses the edited message', async () => {
  const fake = fakeOpencode('chat');
  const { base, post, server } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'schedule a digest', access: 'ask', model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  const session = fake.sessionId();
  const call = (name: string, args = {}) => fake.useTool(name, args, session);
  const input = { text: 'Digest', cron: '0 */6 * * *' };
  const made = await call('create_automation', input);
  const id = made.id;
  expect(made).toMatchObject({ name: 'Digest', cron: '0 */6 * * *', model: MODEL, access: 'ask', on: true });
  await until(() => b.automations.has(id));
  expect(b.automations.get(id)).toEqual(made);
  expect(await call('edit_automation', { id, on: false })).toMatchObject({ nextAt: null });
  const edited = await call('edit_automation', { id, text: 'Weekly report', cron: '30 11 * * mon', on: true });
  expect(edited).toMatchObject({ id, name: 'Digest', cron: '30 11 * * mon', access: 'ask' });
  expect(await call('list_automations')).toEqual([edited]);
  await server.automations.tick(edited.nextAt);
  await until(() => [...b.chats.values()].some((c) => c.automationId === id));
  expect(fake.calls.prompt[1]).toMatchObject({ text: expect.stringContaining('Weekly report') });
  await call('delete_automation', { id });
  await until(() => !b.automations.has(id));
  expect(await call('list_automations')).toEqual([]);
  await expect(call('edit_automation', { id, on: false })).rejects.toThrow(/not found/i);
});

test('automation tools reject invalid schedules and prevent Ask first chats from changing Full access jobs', async () => {
  const fake = fakeOpencode('chat');
  const { post } = await boot(fake.oc);
  await post('/api/chats', { text: 'schedule', access: 'ask', model: MODEL });
  const session = fake.sessionId();
  const { body: job } = await post(AUTOMATIONS_PATH, AUTOMATION);
  const input = { text: 'Report', cron: '0 9 * * 1' };
  await expect(fake.useTool('create_automation', input, 'unknown')).rejects.toThrow(/chat/i);
  for (const change of [{ cron: undefined }, { cron: '0 25 * * *' }, { text: ' ' }, { on: 1 }])
    await expect(fake.useTool('create_automation', { ...input, ...change }, session)).rejects.toThrow();
  for (const name of ['edit_automation', 'delete_automation'])
    await expect(fake.useTool(name, { id: job.id, text: 'run' }, session)).rejects.toThrow(/full access/i);
  expect(await fake.useTool('list_automations', {}, session)).toEqual([job]);
});

test('an automation needs a message, a schedule, a bot, a model you can pick and an access, and every browser hears of it', async () => {
  const { base, post } = await boot(fakeOpencode('chat').oc);
  const b = await browser(base);
  const bad = [
    { text: ' ' },
    { cron: '9:00' },
    { cron: '' },
    { botId: 'nope' },
    { model: 'x/y' },
    { reasoning: 'bogus' },
    { access: 'all' },
    { on: 1 },
  ];
  for (const change of bad) expect((await post(AUTOMATIONS_PATH, { ...AUTOMATION, ...change })).status).toBe(400);
  const before = Date.now();
  const { body: made } = await post(AUTOMATIONS_PATH, AUTOMATION);
  // Without a name it goes by the first line of its message. It runs next at a moment its schedule names.
  expect(made).toMatchObject({ ...AUTOMATION, name: 'say hi' });
  expect(made.nextAt).toBeGreaterThan(before);
  expect(made.nextAt).toBe(nextRun(AUTOMATION.cron, made.nextAt - 1));
  await until(() => b.automations.get(made.id));
  expect((await browser(base)).automations.get(made.id)).toEqual(made);
  // Times are on the server's clock, so browsers are told which clock that is.
  expect(b.utcOffset).toBe(0 - new Date().getTimezoneOffset());

  // Paused, it has no next run. Changes reach the browsers too.
  const { body: paused } = await post(`${AUTOMATIONS_PATH}/${made.id}`, { ...AUTOMATION, name: 'Hi', on: false });
  expect(paused).toMatchObject({ id: made.id, name: 'Hi', on: false, nextAt: null });
  await until(() => b.automations.get(made.id)?.on === false);
  expect((await post(`${AUTOMATIONS_PATH}/${made.id}`, { ...AUTOMATION, cron: '0 9 * * 9' })).status).toBe(400);
  expect((await post(`${AUTOMATIONS_PATH}/nope`, AUTOMATION)).status).toBe(404);

  // A time that already passed today waits for its next day, even though the server was up at that moment.
  const minuteAgo = new Date(Date.now() - 60_000);
  const cron = `${minuteAgo.getMinutes()} ${minuteAgo.getHours()} * * *`;
  const { body: late } = await post(AUTOMATIONS_PATH, { ...AUTOMATION, cron });
  expect(late.nextAt).toBeGreaterThan(Date.now() + 22 * 3_600_000);
});

test("Run now starts a fresh chat with the automation's message, bot, model and access, marked as started by it", async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const settings = { text: 'say hi', botId: 'coding-agent', access: 'ask', on: false };
  const { body: auto } = await post(AUTOMATIONS_PATH, { ...AUTOMATION, ...settings });
  // Also while it is paused.
  const { body: chat } = await post(`${AUTOMATIONS_PATH}/${auto.id}/run`, {});
  expect(chat).toMatchObject({
    automationId: auto.id,
    botId: 'coding-agent',
    access: 'ask',
    model: MODEL,
    title: 'say hi',
  });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect(fake.calls.create[0].permissions).toEqual(rulesOf('ask', '.acobot/bots/coding-agent/MEMORY.md'));
  expect(fake.calls.prompt[0]).toMatchObject({ sessionID: fake.sessionId(), text: 'say hi', files: [] });
  // Nobody watched it run, so it waits as unread.
  expect(b.chats.get(chat.id)).toMatchObject({ automationId: auto.id, unread: true });
  expect((await post(`${AUTOMATIONS_PATH}/nope/run`, {})).status).toBe(404);
});

test('an automation keeps a reasoning level of its model, and runs its chats on it', async () => {
  const fake = fakeOpencode('chat');
  const { post } = await boot(fake.oc);
  // Only a level of the model the automation runs on can be saved, and a model without levels takes none.
  for (const change of [{ reasoning: 'bogus' }, { reasoning: 'high', model: 'opencode/big-pickle' }])
    expect((await post(AUTOMATIONS_PATH, { ...AUTOMATION, ...change })).status).toBe(400);
  const { body: auto } = await post(AUTOMATIONS_PATH, { ...AUTOMATION, reasoning: 'high' });
  expect(auto.reasoning).toBe('high');
  const { body: chat } = await post(`${AUTOMATIONS_PATH}/${auto.id}/run`, {});
  expect(chat.reasoning).toBe('high');
  expect(fake.calls.create[0].model).toEqual({ providerID: 'opencode-go', id: 'kimi-k3.1-pro', variant: 'high' });
});

test('an automation can be renamed or paused while OpenCode is down, as long as its model and level stay the same', async () => {
  const fake = fakeOpencode('chat');
  const { post, server } = await boot(fake.oc);
  const { body: auto } = await post(AUTOMATIONS_PATH, { ...AUTOMATION, reasoning: 'high' });
  server.runner.detach();
  const paused = await post(`${AUTOMATIONS_PATH}/${auto.id}`, { ...auto, name: 'Paused digest', on: false });
  expect(paused.status).toBe(200);
  expect(paused.body).toMatchObject({ name: 'Paused digest', on: false, reasoning: 'high', nextAt: null });
  // A changed level is checked against the model, which needs OpenCode.
  expect(
    (await post(`${AUTOMATIONS_PATH}/${auto.id}`, { ...auto, name: 'Paused digest', reasoning: 'low', on: false }))
      .status,
  ).toBe(502);
});

test('the scheduler runs an automation once its time comes, once, then moves on to its next time; never a paused one', async () => {
  const fake = fakeOpencode('chat');
  const { base, post, server } = await boot(fake.oc);
  const b = await browser(base);
  const { body: daily } = await post(AUTOMATIONS_PATH, { ...AUTOMATION, cron: '0 9 * * *' });
  await post(AUTOMATIONS_PATH, { ...AUTOMATION, cron: '0 9 * * *', on: false });
  await server.automations.tick(daily.nextAt - 1);
  expect(fake.calls.create).toBeUndefined();
  // A look that comes late still runs it.
  await server.automations.tick(daily.nextAt + 30_000);
  expect(fake.calls.create).toHaveLength(1);
  await until(() => [...b.chats.values()].some((c) => c.automationId === daily.id));
  const next = nextRun(daily.cron, daily.nextAt + 30_000);
  expect(next).toBeGreaterThan(daily.nextAt);
  await until(() => b.automations.get(daily.id)?.nextAt === next);
  await server.automations.tick(daily.nextAt + 90_000);
  expect(fake.calls.create).toHaveLength(1);
});

test('an hourly automation that was held up for hours runs once, then goes on at the next whole hour', async () => {
  const fake = fakeOpencode('chat');
  const { post, server } = await boot(fake.oc);
  const { body: hourly } = await post(AUTOMATIONS_PATH, { ...AUTOMATION, cron: '0 * * * *' });
  // As after a laptop slept through five runs.
  const late = hourly.nextAt + 5 * 3_600_000 + 60_000;
  await server.automations.tick(late);
  await server.automations.tick(late + 60_000);
  expect(fake.calls.create).toHaveLength(1);
  expect(server.automations.find(hourly.id)!.nextAt).toBe(hourly.nextAt + 6 * 3_600_000);
});

test('runs missed while the server was off are skipped, not made up for', async () => {
  const db = openDb(':memory:');
  const fake = fakeOpencode('chat');
  const first = await boot(fake.oc, db);
  const { body: auto } = await first.post(AUTOMATIONS_PATH, { ...AUTOMATION, cron: '0 9 * * *' });
  // As if the server was off over its time.
  db.update(automations)
    .set({ nextAt: Date.now() - 60_000 })
    .run();
  const second = await boot(fake.oc, db);
  await second.server.automations.tick(Date.now());
  expect(fake.calls.create).toBeUndefined();
  const b = await browser(second.base);
  await until(() => b.automations.get(auto.id));
  expect(b.automations.get(auto.id)!.nextAt).toBe(nextRun(auto.cron, Date.now()));
});

test('deleting an automation keeps the chats it started, which stop saying so', async () => {
  const { base, post, db } = await boot(fakeOpencode('chat').oc);
  const b = await browser(base);
  const { body: auto } = await post(AUTOMATIONS_PATH, AUTOMATION);
  const { body: chat } = await post(`${AUTOMATIONS_PATH}/${auto.id}/run`, {});
  await until(() => b.automations.get(auto.id) && b.chats.get(chat.id)?.status === 'idle');
  expect((await post(`${AUTOMATIONS_PATH}/${auto.id}/delete`, {})).status).toBe(200);
  await until(() => !b.automations.has(auto.id) && b.chats.get(chat.id)?.automationId === null);
  expect(db.select().from(chats).where(eq(chats.id, chat.id)).get()?.automationId).toBeNull();
  expect((await post(`${AUTOMATIONS_PATH}/${auto.id}/delete`, {})).status).toBe(404);
});

test('scheduled wakes follow the earliest active prompt target across refresh, firing and cancellation', async () => {
  const fake = fakeOpencode('chat');
  const { base, post, server } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  const before = b.chats.get(chat.id);
  const session = fake.calls.prompt[0].sessionID;
  const due = Date.now() + 300_000;
  const prompt = { type: 'prompt', prompt: 'check', to: { session } } as const;
  const wake = {
    id: 'aut_test',
    name: 'Check build',
    directory: '/',
    projectID: 'test',
    sessionID: 'ses_creator',
    action: prompt,
    status: 'active',
    nextDueAt: due,
    runCount: 0,
    time: { created: 1, updated: 1 },
    trigger: { type: 'at', at: new Date(due).toISOString() },
    tz: 'UTC',
  } as const;
  const other = { ...wake, sessionID: session, nextDueAt: due - 1000 };
  const list = fake.oc.client.experimental.automation;
  const later = { ...wake, id: 'aut_later', nextDueAt: due + 600_000 };
  list.list = async () => [
    later,
    wake,
    { ...other, status: 'done' },
    { ...other, status: 'paused' },
    { ...other, action: { ...prompt, to: { session: 'ses_other' } } },
    { ...other, action: { ...prompt, to: { subagent: 'general' } }, trigger: { type: 'every', every: '1 hour' } },
    { ...other, action: { type: 'code', code: 'return 1' } },
    { ...other, nextDueAt: undefined },
    { ...other, expires: Date.now() - 1 },
  ];
  await server.runner.refreshWakes();
  await until(() => b.wakes.get(chat.id) === due);
  const refreshed = await browser(base);
  await until(() => refreshed.wakes.get(chat.id) === due);
  list.list = async () => [later, { ...wake, status: 'done', lastOutcome: 'fired' }];
  await server.runner.refreshWakes();
  await until(() => refreshed.wakes.get(chat.id) === later.nextDueAt);
  list.list = async () => [];
  await server.runner.refreshWakes();
  await until(() => !b.wakes.size && !refreshed.wakes.size);
  expect(b.chats.get(chat.id)).toEqual(before);
});

test('pinning survives reconnect and leaves chat activity alone', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  const before = b.chats.get(chat.id)!;
  expect(before.pinnedAt).toBeNull();
  const path = `/api/chats/${chat.id}/pin`;
  expect((await post(path, { pinned: 'yes' })).status).toBe(400);
  expect((await post('/api/chats/missing/pin', { pinned: true })).status).toBe(404);
  await post(path, { pinned: true });
  await until(() => b.chats.get(chat.id)?.pinnedAt);
  const other = await browser(base);
  await until(() => other.chats.has(chat.id));
  expect(other.chats.get(chat.id)).toEqual({ ...before, pinnedAt: expect.any(Number) });
  await post(path, { pinned: false });
  await until(() => other.chats.get(chat.id)?.pinnedAt === null);
});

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

test('dictation offers its models with their sizes, and a take waits for one to be downloaded', async () => {
  const { base, post } = await boot(fakeOpencode('chat').oc);
  const res = await fetch(`${base}/api/voice/models`);
  const models = (await res.json()) as VoiceModels;
  expect(models.models.map((m) => m.id)).toEqual(['parakeet-v3', 'sense-voice', 'whisper-base-en']);
  expect(models).toMatchObject({ installed: [], downloading: {}, failed: {}, picked: '' });
  // The size is there before anything is downloaded, so a big one is a choice and not a surprise.
  expect(models.models[0].bytes).toBeGreaterThan(600 * 1024 * 1024);

  const take = await post('/api/voice', {});
  expect(take.status).toBe(409);
  expect(take.body.error).toBe('Download a speech model in Settings first.');

  const pick = await post('/api/voice/model', { id: 'parakeet-v3' });
  expect(pick.status).toBe(409);

  const nowhere = await post('/api/voice/models/nowhere', {});
  expect(nowhere.status).toBe(404);
});

test('a model downloaded from Settings is used for dictation, and can be removed again', async () => {
  const dir = mkdtempSync(join(WORK + '-voice-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const { base, post } = await boot(fakeOpencode('chat').oc, undefined, true, voiceWith(dir));
  const started = await post('/api/voice/models/tiny', {});
  expect(started.status).toBe(200);
  await until(async () => ((await (await fetch(`${base}/api/voice/models`)).json()) as VoiceModels).installed.length);
  const listed = (await (await fetch(`${base}/api/voice/models`)).json()) as VoiceModels;
  expect(listed).toMatchObject({ installed: ['tiny'], picked: 'tiny' });

  // A take starts with the model that is on disk, and only that model's words come back.
  const take = await post('/api/voice', {});
  expect(take.status).toBe(200);
  const fed = await fetch(`${base}/api/voice/${take.body.id}`, { method: 'POST', body: new Int16Array(800) });
  expect(fed.status).toBe(200);
  expect(((await fed.json()) as { text: string }).text).toBe('hello');
  // Half a sample is not 16 bit audio.
  const odd = await fetch(`${base}/api/voice/${take.body.id}`, { method: 'POST', body: new Uint8Array(3) });
  expect(odd.status).toBe(400);

  const removed = await post('/api/voice/models/tiny/delete', {});
  expect(removed.body).toMatchObject({ installed: [], picked: '' });
  expect((await post('/api/voice', {})).status).toBe(409);
});

test.each([false, true])(
  'a restored shell cleared outside the event stream stops counting (late report: %s)',
  async (late) => {
    const fake = fakeOpencode('chat');
    const one = await boot(fake.oc);
    const { body: chat } = await one.post('/api/chats', { text: 'install', files: [], model: MODEL });
    await until(() => one.server.runner.chat(chat.id)?.status === 'idle');
    one.server.close();

    const next = fakeOpencode('chat');
    const sessionID = fake.sessionId();
    const shell = {
      kind: 'shell',
      id: 'sh_install',
      shellID: 'sh_install',
      command: 'install',
      sessionID,
      status: 'running',
      time: { started: 42 },
    } as const;
    const build = { ...shell, id: 'sh_build', shellID: 'sh_build', command: 'build' };
    next.oc.client.experimental.job.list = async () => [shell, build];
    const two = await boot(next.oc, one.db);
    const b = await browser(two.base);
    await b.open(chat.id);
    const id = 'job:sh_install:42';
    await until(() => b.items.has(id));
    next.emit({ type: 'session.execution.started', data: { sessionID } });
    const card = loadItems(one.db, chat.id).find((item) => item.id === id);
    if (card?.kind !== 'tool' || !card.job) throw new Error('Expected restored shell');
    saveItem(one.db, chat.id, {
      ...card,
      state: 'failed',
      job: { ...card.job, status: 'cancelled' },
      output: 'Cleared',
    });
    next.oc.client.experimental.job.list = async () => [build];
    if (late) {
      next.emit({
        type: 'session.synthetic',
        data: { sessionID, metadata: { jobID: shell.id, state: 'cancelled' }, text: 'Late report' },
      });
      next.emit({ type: 'experimental.job.updated', data: { info: shell } });
    }
    next.emit({ type: 'session.execution.succeeded', data: { sessionID } });
    expect(two.server.runner.chat(chat.id)?.status).toBe('background');
    expect((await two.post(`/api/chats/${chat.id}/jobs/${id}/cancel`, {})).status).toBe(404);
    next.emit({ type: 'experimental.job.updated', data: { info: { ...build, status: 'completed' } } });
    await until(() => b.chats.get(chat.id)?.status === 'idle');
    expect(b.items.get(id)).toMatchObject({ output: 'Cleared', job: { status: 'cancelled' } });
  },
);

test('background review outlives the reply and stays connected after restart', async () => {
  const fake = fakeOpencode('background');
  const one = await boot(fake.oc);
  const b = await browser(one.base);
  const { body: chat } = await one.post('/api/chats', { text: 'review', files: [], model: MODEL });
  await b.open(chat.id);
  await until(() => b.items.has('call_review'));
  expect(b.chats.get(chat.id)?.status).toBe('background');
  expect(b.items.get('call_review')).toMatchObject({ state: 'running', job: { id: 'job_review' } });
  one.server.close();
  const next = fakeOpencode('chat');
  const info = {
    ...recording('background').find((e) => e.type === 'experimental.job.updated').data.info,
    sessionID: fake.sessionId(),
  };
  next.oc.client.experimental.job.list = async () => [info];
  const two = await boot(next.oc, one.db);
  const c = await browser(two.base);
  await c.open(chat.id);
  next.emit({ type: 'session.tool.input.started', data: { sessionID: 'ses_child', name: 'shell', id: 'check' } });
  await until(() => c.items.has('check'));
  expect(c.items.get('check')).toMatchObject({ parent: 'call_review' });
  expect((await two.post('/api/chats/wrong/jobs/call_review/cancel', {})).status).toBe(404);
  expect((await two.post('/api/chats/' + chat.id + '/jobs/call_review/cancel', {})).status).toBe(200);
  expect(next.calls.cancel).toEqual([{ id: 'job_review' }]);
  next.emit({ type: 'experimental.job.updated', data: { info: { ...info, status: 'cancelled' } } });
  await until(() => c.chats.get(chat.id)?.status === 'idle');
  expect(c.items.get('call_review')).toMatchObject({ state: 'failed', job: { status: 'cancelled' } });
});

test('a resumed reviewer gets a separate card and Stop button after reconnect', async () => {
  const fake = fakeOpencode('background');
  const one = await boot(fake.oc);
  const { body: chat } = await one.post('/api/chats', { text: 'review', files: [], model: MODEL });
  await until(() => one.server.runner.chat(chat.id)?.status === 'background');
  one.server.close();
  const next = fakeOpencode('chat');
  const started = 1792990826000;
  const info = {
    ...recording('background').find((e) => e.type === 'experimental.job.updated').data.info,
    sessionID: fake.sessionId(),
    description: 'Review again',
    time: { started },
  };
  next.oc.client.experimental.job.list = async () => [info];
  next.oc.client.message.list = async () => ({
    cursor: {},
    data: [1, -1].map((offset) => ({
      type: 'synthetic' as const,
      id: 'msg_' + offset,
      time: { created: started + offset },
      text: offset > 0 ? 'New report' : 'First report',
      metadata: { source: 'subagent', childID: 'ses_child', state: 'completed' },
    })),
  });
  const two = await boot(next.oc, one.db);
  const c = await browser(two.base);
  await c.open(chat.id);
  const path = '/api/chats/' + chat.id + '/jobs/';
  expect((await two.post(path + 'call_review/cancel', {})).status).toBe(404);
  const id = 'job:job_review:' + started;
  expect(c.items.get(id)).toMatchObject({ detail: 'Review again', job: { started, status: 'running' } });
  await until(() =>
    loadItems(one.db, chat.id).some((t) => t.id === 'call_review' && t.kind === 'tool' && t.output === 'First report'),
  );
  expect((await two.post(path + encodeURIComponent(id) + '/cancel', {})).status).toBe(200);
  expect(next.calls.cancel).toEqual([{ id: 'job_review' }]);
});

test('reconnect recovers a missed report and discovers a shell that started offline', async () => {
  const fake = fakeOpencode('background');
  const one = await boot(fake.oc);
  const { body: chat } = await one.post('/api/chats', { text: 'review', files: [], model: MODEL });
  await until(() => one.server.runner.chat(chat.id)?.status === 'background');
  one.server.close();

  const next = fakeOpencode('chat');
  const sessionID = 'ses_child';
  const info = {
    kind: 'shell',
    id: 'sh_test',
    shellID: 'sh_test',
    command: 'build',
    sessionID,
    status: 'running',
    time: { started: 42 },
  } as const;
  next.oc.client.experimental.job.list = async () => [info];
  let reads = 0;
  next.oc.client.message.list = async () => {
    if (reads++ < 2) throw new Error('Temporary outage');
    return {
      cursor: {},
      data: [
        {
          type: 'synthetic',
          id: 'msg_report',
          time: { created: 1792990825000 },
          text: '<background-result kind="subagent">Review complete</background-result>',
          metadata: { source: 'subagent', childID: 'ses_child', state: 'completed' },
        },
      ],
    };
  };
  next.oc.client.shell.output = async ({ cursor }) => ({
    location: { directory: one.home },
    data: {
      output: cursor === 904 ? 'latest line' : 'first lines',
      cursor: cursor ? 5000 : 4096,
      size: 5000,
      truncated: false,
    },
  });
  const two = await boot(next.oc, one.db);
  const c = await browser(two.base);
  await c.open(chat.id);
  expect(c.chats.get(chat.id)?.status).toBe('background');
  await until(() => c.items.get('call_review')?.kind === 'tool' && reads === 3);
  expect(loadItems(one.db, chat.id).find((t) => t.id === 'call_review')).toMatchObject({
    state: 'done',
    output: 'Review complete',
  });
  const output = await fetch(two.base + '/api/chats/' + chat.id + '/jobs/job%3Ash_test%3A42/output');
  expect(await output.json()).toEqual({ output: 'latest line' });
  next.emit({ type: 'experimental.job.updated', data: { info: { ...info, status: 'completed' } } });
  await until(() => c.chats.get(chat.id)?.status === 'idle');
});

test('a server without the jobs API still streams ordinary replies', async () => {
  const fake = fakeOpencode('chat');
  fake.oc.client.experimental.job.list = async () => {
    throw new Error('Unknown endpoint');
  };
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'hello', files: [], model: MODEL });
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect([...b.items.values()].some((i) => i.kind === 'message' && i.by === 'bot')).toBe(true);
});

test('CLI, MCP, UI and internal tools share paired threads and access checks', async () => {
  const { vm, work } = await linked();
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const bin = fileURLToPath(new URL('./cli.ts', import.meta.url));
  const env = { ACOBOT_PORT: String(vm.server.port), PATH: process.env.PATH! };
  async function cli(...args: string[]) {
    const { stdout } = await promisify(execFile)(process.execPath, [bin, ...args, '--json'], { env });
    return JSON.parse(stdout);
  }
  const client = new Client({ name: 'acobot-test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, 'mcp'], env }));
  try {
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'list_chats',
        'start_chat',
        'list_groups',
        'wait_chat',
        'list_automations',
        'list_machines',
      ]),
    );
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    const machine = 'work';
    const { group } = await cli('groups', 'create', 'Batch', '--machine', machine);
    const { chat } = await cli('threads', 'create', '--machine', machine, 'Investigate this bug', '--group', group);
    const id = chat.split(':')[1];
    expect(chat).toBe(work.id + ':' + id);
    expect(vm.server.runner.chat(id)).toBeUndefined();
    expect(work.server.runner.chat(id)?.groupId).toBe(group);
    const done = await call('wait_chat', { chat });
    expect(done.isError).toBeFalsy();
    expect(JSON.stringify(done.content)).toContain('Hello there, how are you?');
    expect(await vm.engine.useTool('list_chats', { machine })).toContainEqual(expect.objectContaining({ chat }));
    expect(await cli('threads', 'search', 'Investigate', '--machine', machine)).toContainEqual(
      expect.objectContaining({ chat }),
    );
    expect(await cli('threads', 'read', chat)).toMatchObject({ status: 'idle', items: expect.any(Array) });
    expect((await cli('threads', 'read', chat, '--limit', '1')).items).toHaveLength(1);
    expect(await cli('threads', 'rename', chat, 'New title')).toMatchObject({ chat, title: 'New title' });
    expect((await call('send_message', { chat, text: 'Continue working' })).isError).toBeFalsy();
    expect(JSON.stringify(loadItems(work.db, id))).toContain('Continue working');
    await vm.post(vm.remote + '/api/chats/' + id + '/access', { access: 'full' });
    expect((await call('delete_chat', { chat })).isError).toBe(true);
    await expect(cli('threads', 'send', chat, 'forbidden')).rejects.toThrow(/access/);
    await expect(cli('threads', 'send', chat, 'wrong machine', '--machine', 'unknown')).rejects.toThrow();
    expect(JSON.stringify(loadItems(work.db, id))).not.toContain('forbidden');
    expect((await call('delete_group', { group, machine, deleteChats: true })).isError).toBe(true);
    expect(work.server.runner.chat(id)).toBeDefined();
    expect((await call('pair_machine', { ssh: 'other' })).isError).toBe(true);
    expect((await call('list_automations', { machine })).isError).toBe(true);
    const job = await cli('automations', 'create', 'Check work', '--cron', '15 */6 * * *', '--on', 'false');
    expect(await cli('automations', 'edit', job.id, '--name', 'Review')).toMatchObject({
      name: 'Review',
      cron: '15 */6 * * *',
      on: false,
    });
    expect((await call('delete_automation', { id: job.id })).isError).toBeFalsy();
    expect(vm.server.automations.list()).toEqual([]);
    const full = await cli('automations', 'create', 'Protected', '--cron', '15 12 * * 1', '--access', 'full');
    expect((await call('edit_automation', { id: full.id, on: false })).isError).toBe(true);
    expect((await call('delete_automation', { id: full.id })).isError).toBe(true);
    expect(vm.server.automations.find(full.id)?.on).toBe(true);
    expect(await cli('automations', 'delete', full.id, '--access', 'full')).toEqual({ ok: true });
  } finally {
    await client.close();
  }
}, 30000);

// A standard MCP client over HTTP, sending the key when there is one.
async function overHttp(base: string, key?: string) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'acobot-test', version: '1' });
  const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers } }));
  closers.push(() => void client.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const { isError, content } = (await client.callTool({ name, arguments: args })) as any;
    if (isError) throw new Error(content[0].text);
    return JSON.parse(content[0].text);
  };
  return { client, call };
}

test.each([
  ['ask', 24],
  ['full', 26],
] as const)('MCP over HTTP with %s access offers the stdio tools and runs a chat', async (access, count) => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const mcp = access === 'full' ? { access } : undefined;
  const { base, server } = await boot(fakeOpencode('chat').oc, undefined, true, undefined, undefined, mcp);
  const { client, call } = await overHttp(base);
  const stdio = new Client({ name: 'acobot-test', version: '1' });
  const bin = fileURLToPath(new URL('./cli.ts', import.meta.url));
  const env = { ACOBOT_PORT: String(server.port), PATH: process.env.PATH! };
  await stdio.connect(
    new StdioClientTransport({ command: process.execPath, args: [bin, 'mcp', '--access', access], env }),
  );
  closers.push(() => void stdio.close());
  await client.ping();
  const { tools } = await client.listTools();
  expect(tools).toHaveLength(count);
  expect(tools).toEqual((await stdio.listTools()).tools);
  const { chat } = await call('start_chat', { text: 'hello', model: MODEL });
  expect(server.runner.chat(chat)?.access).toBe(access);
  expect(JSON.stringify(await call('wait_chat', { chat }))).toContain('Hello there, how are you?');
  await expect(call('read_chat', {})).rejects.toThrow(/chat/);
  await server.runner.setAccess(chat, 'full');
  if (access === 'full') expect(await call('delete_chat', { chat })).toEqual({ ok: true });
  else {
    await expect(call('delete_chat', { chat })).rejects.toThrow(/matching access/);
    await expect(call('pair_machine', { ssh: 'other' })).rejects.toThrow(/Tool unavailable/);
  }
});

test('MCP over HTTP needs the API key when one is set, and stays closed to other sites and paired machines', async () => {
  const { base } = await boot(fakeOpencode('chat').oc, undefined, true, undefined, undefined, { key: 'test-key' });
  const post = (headers: Record<string, string> = {}) =>
    fetch(base + '/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
  const authorization = 'Bearer test-key';
  for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: 'test-key' }] as Record<
    string,
    string
  >[]) {
    const refused = await post(headers);
    expect(refused.status).toBe(401);
    expect(refused.headers.get('www-authenticate')).toBe('Bearer');
  }
  expect((await post({ authorization })).status).toBe(200);
  expect((await post({ authorization, origin: 'https://evil.example' })).status).toBe(403);
  expect((await fetch(base + '/mcp', { headers: { authorization } })).status).toBe(405);
  await expect(overHttp(base)).rejects.toThrow();
  const { call } = await overHttp(base, 'test-key');
  expect(await call('list_chats')).toEqual([]);
  const { vm } = await linked();
  expect((await vm.post(vm.remote + '/mcp', {})).status).toBe(403);
});

test('an MCP client that disconnects ends its wait', async () => {
  const { base, post } = await boot(fakeOpencode('background').oc);
  const { client } = await overHttp(base);
  const { body: chat } = await post('/api/chats', { text: 'ask me', model: MODEL });
  const statuses = vi.spyOn(globalThis, 'fetch');
  const polls = () => statuses.mock.calls.filter(([url]) => String(url).endsWith('?status=1')).length;
  void client.callTool({ name: 'wait_chat', arguments: { chat: chat.id, timeout: 60 } }).catch(() => {});
  await until(() => polls() > 0);
  await client.close();
  await new Promise((r) => setTimeout(r, 600));
  const after = polls();
  await new Promise((r) => setTimeout(r, 1200));
  expect(polls()).toBe(after);
  statuses.mockRestore();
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

// A server with one phone that gets its notifications, past the note that says they are on.
async function withPhone(recording: string) {
  const fake = fakeOpencode(recording);
  const s = await boot(fake.oc);
  const service = await pushService(s.home);
  closers.push(service.close);
  const phone = service.phone();
  expect((await s.post('/api/push', phone.subscription)).status).toBe(200);
  expect(phone.notes.splice(0)).toMatchObject([{ title: 'Notifications are on' }]);
  return { ...s, fake, service, phone, file: join(s.home, '.acobot', 'push.json') };
}
// Long enough for a note that should not come to have come.
const settle = () => new Promise((r) => setTimeout(r, 150));

test('a finished chat reaches the phone, and turns with work still running make one sound until it is touched', async () => {
  const { post, server, fake, phone } = await withPhone('chat');
  const { body: chat } = await post('/api/chats', { text: 'say hi', access: 'ask', model: MODEL });
  await until(() => phone.notes.length === 1);
  const { preview } = server.runner.chat(chat.id)!;
  expect(preview).not.toBe('say hi');
  expect(phone.notes[0]).toEqual({ title: expect.any(String), body: preview, path: `/?c=${chat.id}`, alert: true });
  expect(phone.headers.at(-1)).toMatchObject({ ttl: '86400', urgency: 'high' });
  // Google holds notes with one back after 20 in a row.
  expect(phone.headers.at(-1)).not.toHaveProperty('topic');
  // What a turn OpenCode starts by itself looks like, as when a background task reports back.
  const turn = (end: object) => {
    for (const event of [{ type: 'session.execution.started', data: {} }, end] as any[])
      fake.emit({ ...event, data: { ...event.data, sessionID: fake.sessionId() } });
  };
  const done = { type: 'session.execution.succeeded' };
  turn(done);
  await until(() => phone.notes.length === 2);
  expect(phone.notes[1].alert).toBe(true);
  // With a task still running, as in a loop, more turns stay quiet until someone was there.
  const { info } = recording('background').find((e) => e.type === 'experimental.job.updated').data;
  const job = { ...info, sessionID: fake.sessionId() };
  fake.emit({ type: 'experimental.job.updated', data: { info: job } } as any);
  await until(() => server.runner.chat(chat.id)?.status === 'background');
  turn(done);
  await until(() => phone.notes.length === 3);
  expect(phone.notes[2].alert).toBe(false);
  server.runner.touched(chat.id, 90_000);
  turn(done);
  await until(() => phone.notes.length === 4);
  expect(phone.notes[3].alert).toBe(true);
  // The task needs a yes. Going on once it has one is no news, so the last reply does not come again.
  const asked = recording('ask-allow').find((e) => e.type === 'permission.asked').data;
  const { source: _, ...ask } = { ...asked, sessionID: info.childSessionID };
  fake.emit({ type: 'permission.asked', data: ask } as any);
  await until(() => phone.notes.length === 5);
  expect(phone.notes[4].body).toBe('Needs approval: echo hello > note.txt');
  fake.emit({
    type: 'permission.replied',
    data: { sessionID: ask.sessionID, requestID: ask.id, reply: 'once' },
  } as any);
  await until(() => server.runner.chat(chat.id)?.status === 'background');
  await settle();
  expect(phone.notes.length).toBe(5);
  turn({ type: 'session.execution.failed', data: { error: { type: 'api', message: 'Out of credits' } } });
  await until(() => phone.notes.length === 6);
  expect(phone.notes[5]).toMatchObject({ body: expect.stringMatching(/^Failed: .*Out of credits/), alert: true });
});

test('an approval and a question reach the phone with what is asked', async () => {
  const ask = await withPhone('ask-allow');
  const { body: chat } = await ask.post('/api/chats', { text: 'make a note', access: 'ask', model: MODEL });
  await until(() => ask.phone.notes.length === 1);
  expect(ask.phone.notes[0]).toMatchObject({
    body: expect.stringMatching(/^Needs approval: ./),
    path: `/?c=${chat.id}`,
  });
  const card = loadItems(ask.db, chat.id).find((i) => i.kind === 'tool') as Extract<Item, { kind: 'tool' }>;
  await ask.post(`/api/chats/${chat.id}/asks/${card.ask!.requestId}`, { decision: 'once' });
  await until(() => ask.phone.notes.length === 2);
  expect(ask.phone.notes[1].body).toBe(ask.server.runner.chat(chat.id)!.preview);

  const question = await withPhone('question');
  const { body: other } = await question.post('/api/chats', { text: 'ask me', access: 'full', model: MODEL });
  await until(() => question.phone.notes.length === 1);
  const form = loadItems(question.db, other.id).find((i) => i.kind === 'form') as Extract<Item, { kind: 'form' }>;
  expect(question.phone.notes[0].body).toBe(form.fields[0].description || form.fields[0].title);
});

test('a page can ask for a sign of life, and one that gives none is let go', async () => {
  const { base } = await boot(fakeOpencode('chat').oc);
  const page = new WebSocket(base.replace('http', 'ws') + '/ws?ping=1');
  closers.push(() => page.close());
  const heard: string[] = [];
  page.on('message', (data) => heard.push(String(data)));
  await until(() => heard.length === 2);
  expect(heard[0]).toBe(PONG);
  page.send(PING);
  await until(() => heard.length === 3);
  expect(heard[2]).toBe(PONG);

  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => server.once('listening', resolve));
  const pulse = dropSilent(server, 50);
  closers.push(() => (clearInterval(pulse), server.close()));
  const { port } = server.address() as { port: number };
  const connect = (autoPong: boolean) => new WebSocket(`ws://127.0.0.1:${port}`, { autoPong });
  const [here, gone] = [connect(true), connect(false)];
  closers.push(() => here.close());
  await new Promise((resolve) => gone.once('close', resolve));
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(here.readyState).toBe(WebSocket.OPEN);
  expect(server.clients.size).toBe(1);
});

test('a chat someone is at waits until they leave it untouched, and a touch means they saw it', async () => {
  const { base, post, server, fake, phone } = await withPhone('chat');
  const { body: chat } = await post('/api/chats', { text: 'say hi', access: 'ask', model: MODEL });
  await until(() => phone.notes.length === 1);
  const page = async () => {
    const ws = new WebSocket(base.replace('http', 'ws') + '/ws');
    closers.push(() => ws.close());
    await new Promise((resolve) => ws.once('open', resolve));
    ws.send(JSON.stringify({ type: 'open', chatId: chat.id }));
    return (ago: number | null) => ws.send(JSON.stringify({ type: 'touch', ago, chatId: null, preview: true }));
  };
  const touch = await page();
  const finish = async () => {
    for (const type of ['started', 'succeeded'])
      fake.emit({ type: `session.execution.${type}`, data: { sessionID: fake.sessionId() } } as any);
    await until(() => server.runner.chat(chat.id)?.status === 'idle');
  };
  // Open, but nobody ever touched it, as on a computer that went to sleep.
  await finish();
  await until(() => phone.notes.length === 2);

  touch(0);
  await settle();
  await finish();
  await settle();
  expect(phone.notes.length).toBe(2);
  touch(0);
  touch(null);
  await settle();
  expect(phone.notes.length).toBe(2);

  // Touched before the end and then no more: the note comes once the minute is over, here almost at once.
  touch(59_600);
  await settle();
  await finish();
  await settle();
  expect(phone.notes.length).toBe(2);
  await until(() => phone.notes.length === 3);

  // Hiding the page does not wait.
  touch(0);
  await settle();
  await finish();
  touch(null);
  await until(() => phone.notes.length === 4);
});

test('a turn that only started a background task does not say it is done', async () => {
  const { post, server, phone } = await withPhone('background');
  const { body: chat } = await post('/api/chats', { text: 'review', access: 'full', model: MODEL });
  await until(() => server.runner.chat(chat.id)?.status === 'background');
  await settle();
  expect(phone.notes).toEqual([]);
});

test.each([
  ['interrupt', 'working'],
  ['ask-allow', 'needs'],
  ['background', 'background'],
])('an OpenCode restart that cuts off a chat says so once, and not Done: %s while %s', async (name, status) => {
  const { post, server, phone } = await withPhone(name);
  const { body: chat } = await post('/api/chats', { text: 'go', access: 'ask', model: MODEL });
  await until(() => server.runner.chat(chat.id)?.status === status);
  await settle();
  phone.notes.length = 0;
  server.runner.detach();
  server.runner.attach(fakeOpencode('chat').oc);
  await until(() => phone.notes.length > 0);
  await settle();
  expect(phone.notes.map((note) => note.body)).toEqual([expect.stringMatching(/^Failed: OpenCode restarted/)]);
  expect(server.runner.chat(chat.id)).toMatchObject({
    failed: true,
    preview: expect.stringMatching(/^OpenCode restarted/),
  });
});

test('a chat cut off halfway through a reply ends as failed, though the half reply is saved after the error', async () => {
  const { post, server, db, fake } = await withPhone('chat');
  const { body: chat } = await post('/api/chats', { text: 'say hi', access: 'full', model: MODEL });
  const now = () => server.runner.chat(chat.id)!;
  await until(() => now().status === 'idle');
  const emit = (type: string, data = {}) =>
    fake.emit({ type, data: { sessionID: fake.sessionId(), assistantMessageID: 'half', ordinal: 0, ...data } } as any);
  emit('session.execution.started');
  emit('session.text.started');
  emit('session.text.delta', { delta: 'Half a rep' });
  await until(() => now().status === 'working');
  await settle();
  server.runner.detach();
  server.runner.attach(fakeOpencode('chat').oc);
  await until(() => now().status === 'idle');
  expect(loadItems(db, chat.id).some((i) => i.kind === 'message' && i.text === 'Half a rep')).toBe(true);
  expect(now()).toMatchObject({ failed: true, preview: expect.stringMatching(/^OpenCode restarted/) });
});

test('a chat the user stopped does not notify', async () => {
  const { post, server, db, phone } = await withPhone('interrupt');
  const { body: chat } = await post('/api/chats', { text: 'sleep', access: 'full', model: MODEL });
  await until(() => loadItems(db, chat.id).some((i) => i.kind === 'tool'));
  await post(`/api/chats/${chat.id}/stop`, {});
  await until(() => server.runner.chat(chat.id)?.status === 'idle');
  await settle();
  expect(phone.notes).toEqual([]);
  expect(server.runner.chat(chat.id)?.failed).toBe(false);
});

test('a chat another chat started keeps its end to itself, but not a failure', async () => {
  const { post, server, fake, phone } = await withPhone('chat');
  await post('/api/chats', { text: 'coordinate', access: 'ask', model: MODEL });
  await until(() => phone.notes.length === 1);
  const { chat } = await fake.useTool('start_chat', { text: 'explore' }, fake.sessionId());
  const worker = fake.sessionId();
  const emit = (type: string, data = {}) => fake.emit({ type, data: { ...data, sessionID: worker } } as any);
  emit('session.execution.succeeded');
  await until(() => server.runner.chat(chat)?.status === 'idle');
  await settle();
  expect(phone.notes.length).toBe(1);
  emit('session.execution.started');
  emit('session.execution.failed', { error: { type: 'api', message: 'Out of credits' } });
  await until(() => phone.notes.length === 2);
  expect(phone.notes[1]).toMatchObject({ body: expect.stringMatching(/^Failed: /), path: `/?c=${chat}` });
});

test('an automation that finishes notifies through its chat, and one that cannot start says why', async () => {
  const { post, server, phone } = await withPhone('chat');
  const daily = { name: 'Digest', text: 'sum up', cron: '0 8 * * *', on: true };
  await post(AUTOMATIONS_PATH, { ...daily, botId: DEFAULT_BOT.id, model: MODEL, reasoning: '', access: 'full' });
  const due = () => server.automations.tick(server.automations.list()[0].nextAt!);
  await due();
  await until(() => phone.notes.length === 1);
  expect(phone.notes[0].path).toMatch(/^\/\?c=/);
  server.runner.detach();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await due();
  log.mockRestore();
  await until(() => phone.notes.length === 2);
  expect(phone.notes[1]).toEqual({
    title: 'Digest',
    body: 'Did not run: OpenCode is not running right now.',
    path: `/?t=automations&run=${server.automations.list()[0].id}`,
    alert: true,
  });
});

test('devices survive a restart, are private to this account, and leave the list when gone or turned off', async () => {
  const { base, post, service, phone, file } = await withPhone('chat');
  const saved = () => JSON.parse(readFileSync(file, 'utf8'));
  expect(statSync(file).mode & 0o777).toBe(0o600);
  // The page gets the public key and nothing else.
  expect(await (await fetch(base + '/api/push')).json()).toEqual({ key: saved().keys.publicKey });
  const again = openPush(file);
  expect(again.key).toBe(saved().keys.publicKey);

  // Sending it again changes nothing. A second phone joins.
  await post('/api/push', phone.subscription);
  const other = service.phone();
  await post('/api/push', other.subscription);
  expect(phone.notes).toEqual([]);
  expect(saved().devices).toEqual([phone.subscription, other.subscription]);

  // The app is gone from the first phone, and the second one's service has a bad moment.
  phone.status = 410;
  other.status = 500;
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await post('/api/chats', { text: 'say hi', access: 'ask', model: MODEL });
  await until(() => log.mock.calls.length === 2);
  // A subscription is a secret, so the log does not name it.
  expect(JSON.stringify(log.mock.calls)).not.toContain('/send/');
  log.mockRestore();
  expect(saved().devices).toEqual([other.subscription]);

  await post('/api/push/delete', { endpoint: other.subscription.endpoint });
  expect(saved().devices).toEqual([]);
});

test('a device that cannot be reached is refused when it is added, after a second try', async () => {
  const { post, service, phone, file } = await withPhone('chat');
  // Google does this for a moment to some devices that just signed up.
  const slow = service.phone();
  slow.status = 410;
  const adding = post('/api/push', slow.subscription);
  await settle();
  slow.status = 201;
  expect((await adding).status).toBe(200);
  expect(slow.notes.length).toBe(1);
  await post('/api/push/delete', { endpoint: slow.subscription.endpoint });
  const dead = service.phone();
  dead.status = 403;
  const { status, body } = await post('/api/push', dead.subscription);
  expect({ status, error: body.error }).toEqual({ status: 502, error: expect.stringContaining('403') });
  for (const bad of [null, {}, { ...phone.subscription, endpoint: 'http://127.0.0.1:1/' }, { endpoint: 'https://x.y' }])
    expect((await post('/api/push', bad)).status).toBe(400);
  expect(JSON.parse(readFileSync(file, 'utf8')).devices).toEqual([phone.subscription]);
  // Paired machines only get to the chats.
  expect(allowed('/api/push', 'GET') || allowed('/api/push', 'POST') || allowed('/api/push/delete', 'POST')).toBe(
    false,
  );
});
