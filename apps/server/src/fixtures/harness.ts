import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
// The real server on a free port, with a stand-in for OpenCode that plays recordings back. Shared by the server tests.
import { type Artifact, type Automation, type Chat, type Item, type ServerEvent } from '@acobot/shared';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { ClientMcpTool } from '@opencode/client/mcp';
import { afterEach, expect } from 'vite-plus/test';
import { WebSocket } from 'ws';
import { openDb, type Db } from '../db.ts';
import type { OcEvent } from '../opencode.ts';
import { type Oc } from '../runner.ts';
import { startServer, type Deps } from '../server.ts';
import { openMachines, type Machines } from '../machines.ts';
import { randomUUID } from 'node:crypto';
import { openVoice, type Engine, type Model, type Voice } from '../voice.ts';
import { recording } from './recording.ts';
import { TEMP } from './temp.ts';
import { pushService } from './push-service.ts';
import MODELS from './models.json' with { type: 'json' };
import PROVIDERS from './providers.json' with { type: 'json' };
import SKILLS from './skills.json' with { type: 'json' };

// In the temp folder, which is often in memory. A database file waits for the disk on every write, and on a busy disk
// that made tests run out of time.
export const WORK = join(TEMP, 'acobot-test');
// A model the recorded list has, with reasoning levels. OpenCode's recorded default is separate: it changes with the
// account, so tests that need it take it from the recording.
export const MODEL = 'opencode-go/kimi-k3.1-pro';
export const CLAUDE_MODELS = {
  commands: [],
  models: ['sonnet', 'haiku'].map((id) => ({ id, name: id, group: 'Claude Code', levels: [], context: 200000 })),
};
export const DEFAULT_MODEL = `${MODELS.default.providerID}/${MODELS.default.id}`;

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
export function fakeOpencode(name: string, defaultModel = MODELS.default) {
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

export const closers: (() => void)[] = [];
afterEach(() => closers.splice(0).forEach((close) => close()));

// `attach: false` leaves OpenCode away, the way it is while it is still starting.
export async function boot(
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
export async function linked(name = 'chat') {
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

// A browser: keeps the chat list and the items of the chat it has open, like the web app does.
export async function browser(base: string) {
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
  // The first message says what there is.
  await new Promise((r) => ws.once('message', r));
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
export function voiceWith(dir: string) {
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

export const until = async (check: () => unknown) => {
  for (let i = 0; i < 200 && !(await check()); i++) await new Promise((r) => setTimeout(r, 10));
  expect(await check()).toBeTruthy();
};
export const kinds = (items: Map<string, Item>) => [...items.values()].sort((a, b) => a.at - b.at).map((i) => i.kind);

// A server with one phone that gets its notifications, past the note that says they are on.
export async function withPhone(recording: string) {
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
export const settle = () => new Promise((r) => setTimeout(r, 150));

// A database from before one migration, with the ones before it applied.
export function oldDb(dir: string, file: string, tag: string) {
  const migrationsFolder = join(dir, 'drizzle');
  cpSync(fileURLToPath(new URL('../../drizzle', import.meta.url)), migrationsFolder, { recursive: true });
  const journal = join(migrationsFolder, 'meta', '_journal.json');
  const all = JSON.parse(readFileSync(journal, 'utf8'));
  writeFileSync(journal, JSON.stringify({ ...all, entries: all.entries.filter((e: { tag: string }) => e.tag < tag) }));
  const sqlite = new Database(file);
  migrate(drizzle(sqlite), { migrationsFolder });
  return sqlite;
}
