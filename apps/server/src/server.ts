import {
  ACCESS,
  ENGINES,
  isBusy,
  isEngine,
  PING,
  PONG,
  ARTIFACTS_PATH,
  AUTOMATIONS_PATH,
  CHAT_TITLE_MAX,
  DECISIONS,
  FILE_MAX_BYTES,
  FILES_PATH,
  VOICE_PATH,
  imageType,
  WS_PATH,
  type Access,
  type Engine,
  type ClientEvent,
  type Model,
  type NewAutomation,
  type NewBot,
  type NewMessage,
} from '@acobot/shared';
import { serve, upgradeWebSocket } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono, type Context } from 'hono';
import { compress } from 'hono/compress';
import { bodyLimit } from 'hono/body-limit';
import { etag, RETAINED_304_HEADERS } from 'hono/etag';
import { timingSafeEqual } from 'hono/utils/buffer';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { once } from 'node:events';
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { type WebSocket, WebSocketServer } from 'ws';
import { newComment, openArtifacts } from './artifacts.ts';
import { CHECK_MS, readAutomationFields } from './automations.ts';
import { openMemorySchedule, TIME } from './memory.ts';
import { openBots, type Bots } from './bots.ts';
import { commands } from './commands.ts';
import { DEFAULT_BOT, getSetting, listChats, setSetting, type Db } from './db.ts';
import { sql } from 'drizzle-orm';
import { activity, opening, page, searchMessages, toolDetails, userMarkers } from './pages.ts';
import { openFiles } from './files.ts';
import { createHub } from './hub.ts';
import { chatList, readChat, readChatTitle, searchChats } from './history.ts';
import { mcpServer } from './mcp.ts';
import { z } from 'zod';
import { createRunner, levelOf, speedOf } from './runner.ts';
import { findShown, PAGE, SHOWN_MAX_BYTES } from './shown.ts';
import { openPush, subscription } from './push.ts';
import { openVoice, type Voice } from './voice.ts';
import { allowed, type Bindings, type Machines } from './machines.ts';

// `home`: the folder OpenCode sessions start in. `uploads`: where uploaded files are kept.
// `artifacts`: where copies of the pages bots make are kept. `bots`: where each bot
// keeps its memory. `models`: where speech models are downloaded. `push`: the file that remembers which devices get
// notifications. `web`: the built web app, if there is one.
export type Deps = {
  machines?: Machines;
  db: Db;
  home: string;
  uploads: string;
  artifacts: string;
  bots: string;
  models: string;
  push: string;
  web?: string;
  // Tests pass their own voice with a fake engine, so no model is downloaded.
  voice?: Voice;
  // What MCP clients may do over HTTP (Ask first unless set), and the key they must send, if any.
  mcp?: { access?: Access; key?: string };
};

export const isAccess = (value: unknown): value is Access => ACCESS.some((a) => a.id === value);

// The words and files of a message, or null if it has neither or names a file that was never uploaded.
function readMessage(body: Record<string, unknown>, known: (id: unknown) => boolean): NewMessage | null {
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  const files = body.files ?? [];
  if (!Array.isArray(files) || !files.every(known) || (!text && !files.length)) return null;
  return { text, files };
}

// A bot's name (trimmed, not empty) and prompt, or null.
function readBot(body: Record<string, unknown>): NewBot | null {
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 40) : '';
  if (!name || typeof body.prompt !== 'string') return null;
  return { name, prompt: body.prompt.trim() };
}

// What an automation is made of, or null if any part cannot be used. Without a name it goes by the first line of its
// message. `pickable` says whether a model can be picked. An automation whose model and reasoning level are unchanged
// (`kept`) is taken as it is, without asking OpenCode, so it can still be renamed, rescheduled or paused while
// OpenCode is down. Any other model or level is checked against the model.
async function readAutomation(
  body: Record<string, unknown>,
  bots: Bots,
  pickable: (id: unknown, engine: Engine) => Promise<Model | undefined>,
  kept?: { engine: Engine; model: string; reasoning: string; speed: string },
): Promise<NewAutomation | null> {
  const fields = readAutomationFields(body);
  const bot = bots.get(body.botId);
  const model = typeof body.model === 'string' ? body.model : '';
  if (!fields || !bot || !isAccess(body.access)) return null;
  const engine = body.engine ?? kept?.engine ?? 'opencode';
  if (!isEngine(engine)) return null;
  const unchanged =
    !!kept &&
    kept.engine === engine &&
    model === kept.model &&
    body.reasoning === kept.reasoning &&
    (body.speed ?? '') === kept.speed;
  const picked = unchanged ? undefined : await pickable(model, engine);
  if ((engine !== kept?.engine || model !== kept?.model) && !picked) return null;
  // A model that is gone keeps the level it was given; any other must have it.
  const reasoning: unknown = picked ? levelOf(picked, body.reasoning) : body.reasoning;
  if (typeof reasoning !== 'string') return null;
  const speed = picked
    ? speedOf(picked, body.speed)
    : unchanged
      ? kept.speed
      : body.speed === undefined
        ? ''
        : undefined;
  if (speed === undefined) return null;
  return { ...fields, engine, botId: bot.id, model, reasoning, speed, access: body.access };
}
const NOT_AN_AUTOMATION =
  'Needs a message, a 5-field cron expression, a bot, a model you can pick, a reasoning level it has, an access and on or off.';

export function createApp(deps: Deps) {
  const { db, home, uploads, bots: botsDir, models, web, voice: own, machines, mcp = {} } = deps;
  const hub = createHub();
  const files = openFiles(uploads);
  const bots = openBots(db, botsDir);
  const artifacts = openArtifacts(db, hub, { dir: deps.artifacts, home, uploads });
  const push = openPush(deps.push);
  const runner = createRunner(db, hub, files, bots, artifacts, { home, machines, notify: push.send });
  const { automations } = runner;
  const voice =
    own ??
    openVoice({
      dir: models,
      picked: () => getSetting(db, 'voiceModel'),
      pick: (id) => setSetting(db, 'voiceModel', id),
    });
  const known = (id: unknown) => files.find(id) !== null;
  // A model that can be picked right now, or undefined.
  const pickable = async (id: unknown, engine: Engine = 'opencode') =>
    (await runner.models(engine)).models.find((m) => m.id === id);
  const preferredEngine = () => {
    const saved = getSetting(db, 'defaultEngine');
    return isEngine(saved) ? saved : undefined;
  };
  async function newChatModels() {
    const saved = preferredEngine();
    const engine = saved ?? 'opencode';
    const first = await runner.models(engine).catch((err: Error) => ({
      models: [],
      default: '',
      defaultAccess: 'ask' as const,
      error: err.message,
    }));
    // Only automatic picks can fall back. Keep the saved choice for when it works again.
    if (!first.default) {
      for (const other of Object.keys(ENGINES) as Engine[]) {
        if (other === engine) continue;
        const result = await runner.models(other).catch(() => null);
        if (result?.default) return { engine: other, ...result };
      }
    }
    return { engine, ...first };
  }
  const memory = openMemorySchedule(db, bots, runner, async () => {
    const { engine, default: model } = await newChatModels();
    return model ? { engine, model } : null;
  });
  const app = new Hono<{ Bindings: Bindings }>();
  // Tailscale does not compress. Pictures, parts of files and event streams are sent as they are.
  app.use(compress());

  // Only our own pages may talk to the server, so another website open in the same browser cannot drive the
  // computer. The address must be this machine or a Tailscale name: a page on some other name could otherwise
  // point that name at 127.0.0.1 (DNS rebinding) and pass the origin check. A proxy in front (Tailscale, the dev
  // server) passes the address the browser used as `x-forwarded-host`. A page can set that one itself, so the real
  // host has to be ours too.
  app.use(async (c, next) => {
    if (c.req.path.startsWith('/peer/') ? !c.env?.peer : c.env?.peer && !allowed(c.req.path, c.req.method))
      return c.json({ error: 'Not a chat operation.' }, 403);
    const origin = c.req.header('origin');
    const host = c.req.header('host') ?? '';
    const address = c.req.header('x-forwarded-host') ?? host;
    const ours = /^(127\.0\.0\.1|localhost|[a-z0-9-]+\.[a-z0-9-]+\.ts\.net)(:\d+)?$/i;
    if (!ours.test(host) || !ours.test(address) || (origin && new URL(origin).host !== address))
      return c.json({ error: 'Wrong site.' }, 403);
    await next();
  });

  // A failed call to OpenCode becomes a readable error instead of a crash.
  app.onError((err, c) => c.json({ error: err.message }, 502));

  app.get('/api/health', (c) => c.json({ ok: true, pid: process.pid }));
  // MCP over Streamable HTTP, without sessions: each POST gets its own server and answers as an event stream.
  // The tools call this server's own API, exactly as they do from `acobot mcp`.
  app.all('/mcp', async (c) => {
    if (mcp.key && !(await timingSafeEqual(`Bearer ${mcp.key}`, c.req.header('authorization') ?? '')))
      return c.json({ error: 'Wrong or missing API key.' }, 401, { 'WWW-Authenticate': 'Bearer' });
    if (c.req.method !== 'POST') return c.json({ error: 'Use POST.' }, 405, { Allow: 'POST' });
    const { access = 'ask' } = mcp;
    const base = `http://127.0.0.1:${c.env.incoming.socket.localPort}`;
    const server = await mcpServer(commands(base, access, access === 'full'));
    // Without a session the result cannot be fetched later, so a client that leaves ends its wait.
    c.req.raw.signal.addEventListener('abort', () => void server.close());
    const transport = new WebStandardStreamableHTTPServerTransport();
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });
  // The browser asks for these again each time. If nothing changed, it is told so and uses the copy it has. The CSP is
  // sent along, or a page kept from before an update would stay under the old one.
  const kept = ['/api/shown', `${ARTIFACTS_PATH}/:id`];
  const retainedHeaders = [...RETAINED_304_HEADERS, 'content-security-policy'];
  app.on('GET', [...kept, ...kept.map((path) => `/api/remote/:machine${path}`)], etag({ retainedHeaders }));
  machines?.install(app);
  app.get('/peer/chats', (c) => c.json(chatList(db)));
  app.post('/peer/groups', async (c) => {
    const { name, args, access } = await c.req.json();
    if (!machines || !isAccess(access)) return c.json({ error: 'Invalid group request.' }, 400);
    return c.json(await runner.groups.run(name, args, access, '', machines.id));
  });
  app.post('/peer/models', async (c) => {
    const engine = z.custom<Engine>(isEngine).parse((await c.req.json()).engine);
    const catalog = await runner.models(engine);
    return c.json({
      engine,
      default: catalog.default,
      models: catalog.models.map(({ id, name, levels, speeds }) => ({ id, name, levels, speeds })),
    });
  });
  // A separate route keeps older peers from silently starting a grouped chat at top level.
  app.on('POST', ['/peer/message', '/peer/group-message'], async (c) => {
    const { text, chat, from, access, engine, model, reasoning, speed, group } = await c.req.json();
    if (
      !isAccess(access) ||
      typeof text !== 'string' ||
      !text.trim() ||
      typeof from !== 'string' ||
      !/^[\da-f-]{36}$/i.test(from)
    )
      return c.json({ error: 'Invalid sender or message.' }, 400);
    const sender = `${c.env.peer}:${from}`;
    const message = { text, files: [] };
    if (chat !== undefined) {
      const target = typeof chat === 'string' && runner.chat(chat);
      if (!target) return c.json({ error: 'Chat not found.' }, 404);
      if (target.access !== access) return c.json({ error: 'Remote chats need matching access.' }, 403);
      await runner.send(chat, message, sender);
      return c.json({ ok: true, canReply: true });
    }
    const made = await runner.startFrom(
      message,
      { id: sender, engine, access, botId: DEFAULT_BOT.id },
      { model, reasoning, speed, group },
    );
    return c.json({ chat: made.id });
  });

  app.post('/peer/delete', async (c) => {
    const { chat, access } = await c.req.json();
    const target = typeof chat === 'string' && runner.chat(chat);
    if (!target) return c.json({ error: 'Chat not found.' }, 404);
    if (target.access !== access) return c.json({ error: 'Remote chats need matching access.' }, 403);
    return (await runner.remove(chat)) ? c.json({ ok: true }) : c.json({ error: 'Chat not found.' }, 404);
  });

  // The UI receives these over its socket. A stateless client must not mark chats read.
  app.get('/api/chats', (c) => c.json(listChats(db)));
  app.get('/api/history', (c) =>
    c.json(searchChats(db, c.req.query('query') ?? '', undefined, Number(c.req.query('limit')) || undefined)),
  );
  app.get('/api/threads/:id', (c) => {
    const id = c.req.param('id');
    const chat = runner.chat(id);
    if (!chat) return c.json({ error: 'Chat not found.' }, 404);
    if (c.req.query('status')) return c.json(chat);
    const before = Number(c.req.query('before'));
    if (Number.isSafeInteger(before)) return c.json({ ...chat, ...page(db, id, { before }) });
    const around = c.req.query('around');
    const limit = Number(c.req.query('limit')) || undefined;
    const history = around || limit ? readChat(db, id, around, limit) : opening(db, id, runner.live(id));
    return c.json({ ...chat, ...history });
  });
  app.post('/api/groups/:name', async (c) => {
    const { access, ...args } = await c.req.json();
    if (!isAccess(access)) return c.json({ error: 'Invalid access.' }, 400);
    const name = c.req.param('name');
    if ((name === 'move_chat' || name === 'remove_chat_from_group') && !args.chats)
      return c.json({ error: 'Select chats to move.' }, 400);
    return c.json(await runner.groups.run(name, args, access, '', c.env?.peer ? machines?.id : undefined));
  });

  // The CLI and MCP tools change a chat through these paths, which check the caller's access. The web app uses
  // /api/chats, which does not. Paths of their own, so an older server that does not check refuses the call.
  app.use('/api/threads/:id/*', async (c, next) => {
    const access = c.req.header('x-acobot-access');
    if (c.req.method === 'POST') {
      await c.req.json();
      const chat = runner.chat(c.req.param('id'));
      if (!chat) return c.json({ error: 'Chat not found.' }, 404);
      if (!isAccess(access) || (access !== chat.access && (c.env?.peer || access === 'ask')))
        return c.json({ error: 'This chat requires matching access.' }, 403);
      runner.groups.checkChat(chat);
    }
    await next();
  });

  app.on('POST', ['/api/chats', '/api/threads'], async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const message = readMessage(body, known);
    if (body.engine !== undefined && !isEngine(body.engine)) return c.json({ error: 'Unknown engine.' }, 400);
    const {
      engine,
      models,
      default: fallback,
      defaultAccess,
      error,
    } = body.engine === undefined
      ? await newChatModels()
      : { engine: body.engine, ...(await runner.models(body.engine)) };
    if (error) return c.json({ error }, 503);
    const model = models.find((m) => m.id === (body.model ?? fallback));
    const access = body.access ?? defaultAccess;
    const bot = bots.get(body.botId ?? DEFAULT_BOT.id);
    const reasoning = model && levelOf(model, body.reasoning);
    const speed = model && speedOf(model, body.speed);
    if (!message || !isAccess(access) || !model || reasoning === undefined || !bot || speed === undefined)
      return c.json(
        { error: 'Needs words or files, an access mode, a model you can pick, a reasoning level it has and a bot.' },
        400,
      );
    return c.json(
      await runner.create(
        { ...message, engine, access, model: model.id, reasoning, speed, botId: bot.id },
        null,
        undefined,
        body.group === undefined ? null : runner.groups.requireGroup(body.group),
      ),
    );
  });

  app.get('/api/bots', (c) => c.json(c.env?.peer ? bots.list().map(({ id, name }) => ({ id, name })) : bots.list()));

  app.post('/api/bots', async (c) => {
    const bot = readBot(await c.req.json().catch(() => ({})));
    return bot ? c.json(bots.add(bot)) : c.json({ error: 'A bot needs a name.' }, 400);
  });

  // A changed prompt is used from the bot's next chat on.
  app.post('/api/bots/:id', async (c) => {
    const bot = readBot(await c.req.json().catch(() => ({})));
    if (!bot) return c.json({ error: 'A bot needs a name.' }, 400);
    const saved = bots.edit(c.req.param('id'), bot);
    return saved ? c.json(saved) : c.json({ error: 'Bot not found.' }, 404);
  });

  // Consolidates the bot's memory with the engine's default model and saves it straight away.
  app.post('/api/bots/:id/memory', async (c) => {
    const bot = bots.get(c.req.param('id'));
    if (!bot) return c.json({ error: 'Bot not found.' }, 404);
    const engine = (await c.req.json().catch(() => null))?.engine;
    if (!isEngine(engine)) return c.json({ error: 'Unknown engine.' }, 400);
    if (!bots.hasMemory(bot)) return c.json({ files: [], changed: false });
    const { default: model, error } = await runner.models(engine);
    if (!model) return c.json({ error: error || 'Choose a default model first.' }, 503);
    const result = await memory.consolidate(bot, engine, model);
    return result ? c.json(result) : c.json({ error: 'Memory changed while consolidating. Try again.' }, 409);
  });

  app.on('POST', ['/api/chats/:id/messages', '/api/threads/:id/messages'], async (c) => {
    const message = readMessage(await c.req.json().catch(() => ({})), known);
    if (!message) return c.json({ error: 'Needs words or files.' }, 400);
    if (!runner.has(c.req.param('id'))) return c.json({ error: 'Chat not found.' }, 404);
    const id = c.req.param('id');
    if (message.text === '/fork' && runner.chat(id)?.engine === 'codex') {
      if (message.files.length) return c.json({ error: 'Fork without attachments.' }, 400);
      return c.json({ fork: (await runner.fork(id)).id });
    }
    void runner.send(id, message);
    return c.json({ ok: true });
  });

  app.post('/api/chats/:id/pin', async (c) => {
    const pinned = (await c.req.json().catch(() => null))?.pinned;
    if (typeof pinned !== 'boolean') return c.json({ error: 'Expected a boolean pin state.' }, 400);
    const chat = runner.pin(c.req.param('id'), pinned);
    return chat ? c.json(chat) : c.json({ error: 'Chat not found.' }, 404);
  });

  app.post('/api/chats/:id/access', async (c) => {
    const { access } = await c.req.json().catch(() => ({}));
    if (!isAccess(access)) return c.json({ error: 'Not an access mode.' }, 400);
    const chat = await runner.setAccess(c.req.param('id'), access);
    return chat ? c.json(chat) : c.json({ error: 'Chat not found.' }, 404);
  });

  app.post('/api/chats/:id/model', async (c) => {
    const model = await pickable((await c.req.json().catch(() => ({}))).model, runner.chat(c.req.param('id'))?.engine);
    if (!model) return c.json({ error: 'Not a model you can pick.' }, 400);
    const chat = await runner.setModel(c.req.param('id'), model);
    return chat ? c.json(chat) : c.json({ error: 'Chat not found.' }, 404);
  });

  // How hard the chat's model thinks next: one of its levels, or '' for the model's own default.
  app.post('/api/chats/:id/reasoning', async (c) => {
    const { reasoning, speed } = await c.req.json().catch(() => ({}));
    const chat = runner.chat(c.req.param('id'));
    if (!chat) return c.json({ error: 'Chat not found.' }, 404);
    const model = await pickable(chat.model, chat.engine);
    if (!model) return c.json({ error: 'This chat has no model to reason with.' }, 400);
    if (speed !== undefined) {
      const choice = speedOf(model, speed);
      if (chat.engine !== 'codex' || choice === undefined) return c.json({ error: 'Not a speed that model has.' }, 400);
      return c.json(runner.setSpeed(chat.id, model, choice));
    }
    const level = levelOf(model, reasoning);
    if (level === undefined) return c.json({ error: 'Not a reasoning level that model has.' }, 400);
    const updated = await runner.setReasoning(chat.id, model, level);
    return updated ? c.json(updated) : c.json({ error: 'Chat not found.' }, 404);
  });

  app.on('POST', ['/api/chats/:id/delete', '/api/threads/:id/delete'], async (c) => {
    const ok = await runner.remove(c.req.param('id'));
    return ok ? c.json({ ok }) : c.json({ error: 'Chat not found.' }, 404);
  });

  app.on('POST', ['/api/chats/:id/rename', '/api/threads/:id/rename'], async (c) => {
    const title = readChatTitle((await c.req.json().catch(() => null))?.title);
    if (!title) return c.json({ error: `Provide a one-line title of up to ${CHAT_TITLE_MAX} characters.` }, 400);
    const chat = runner.rename(c.req.param('id'), title);
    return chat ? c.json(chat) : c.json({ error: 'Chat not found.' }, 404);
  });

  app.post('/api/chats/:id/title', async (c) => {
    if (!runner.has(c.req.param('id'))) return c.json({ error: 'Chat not found.' }, 404);
    return c.json(await runner.retitle(c.req.param('id')));
  });

  app.get('/api/search', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(searchMessages(db, c.req.query('q') ?? '', c.req.query('bot')));
  });
  app.get('/api/chats/:id/items', (c) => {
    const id = c.req.param('id');
    if (!runner.has(id)) return c.json({ error: 'Chat not found.' }, 404);
    for (const direction of ['before', 'after', 'around'] as const) {
      const value = Number(c.req.query(direction));
      if (Number.isSafeInteger(value) && value >= 0) return c.json(page(db, id, { [direction]: value }));
    }
    return c.json({ error: 'Expected a message time.' }, 400);
  });
  app.get('/api/chats/:id/markers', (c) => c.json(userMarkers(db, c.req.param('id'))));
  app.get('/api/chats/:id/activity', (c) => c.json(activity(db, c.req.param('id'))));
  app.get('/api/chats/:id/tools/:item', (c) => {
    const details = toolDetails(db, c.req.param('id'), c.req.param('item'));
    return details ? c.json(details) : c.json({ error: 'Tool not found.' }, 404);
  });

  for (const name of ['models', 'commands'] as const)
    app.get(`/api/${name}`, async (c) => {
      const engine = c.req.query('engine') ?? 'opencode';
      if (name === 'models' && engine === 'default') return c.json(await newChatModels());
      if (!isEngine(engine)) return c.json({ error: 'Unknown engine.' }, 400);
      return c.json(await runner[name](engine));
    });

  app.get('/api/settings/harness', (c) => c.json({ engine: preferredEngine() ?? 'opencode' }));
  app.post('/api/settings/harness', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isEngine(body?.engine)) return c.json({ error: 'Unknown engine.' }, 400);
    setSetting(db, 'defaultEngine', body.engine);
    return c.json({ engine: body.engine });
  });

  app.get('/api/settings/memory', (c) => {
    const time = c.req.query('time');
    if (time !== undefined && !TIME.test(time)) return c.json({ error: 'Use HH:MM.' }, 400);
    return c.json(memory.settings(time));
  });

  app.post('/api/settings/memory', async (c) => {
    const parsed = z
      .object({
        on: z.boolean(),
        time: z.string().regex(TIME),
        engine: z.custom<Engine>(isEngine),
        model: z.string(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid memory schedule.' }, 400);
    const value = parsed.data;
    if (value.on && !(await pickable(value.model, value.engine)))
      return c.json({ error: 'Choose an available model.' }, 400);
    memory.save(value);
    return c.json(memory.settings());
  });

  // Saves the defaults that were sent, each of which must be one that can be picked.
  app.post('/api/settings', async (c) => {
    const { defaultModel, defaultAccess, engine = 'opencode' } = await c.req.json().catch(() => ({}));
    if (!isEngine(engine)) return c.json({ error: 'Unknown engine.' }, 400);
    if (defaultModel !== undefined && !(await pickable(defaultModel, engine)))
      return c.json({ error: 'Not a model you can pick.' }, 400);
    if (defaultAccess !== undefined && !isAccess(defaultAccess)) return c.json({ error: 'Not an access mode.' }, 400);
    if (defaultModel) setSetting(db, engine === 'opencode' ? 'defaultModel' : `${engine}Model`, defaultModel);
    if (defaultAccess) setSetting(db, 'defaultAccess', defaultAccess);
    return c.json(await runner.models(engine));
  });

  // Notifications: the key a browser subscribes with, and the browsers that did. A browser sends its subscription again
  // when settings open, to check it is still on the list.
  app.get('/api/push', (c) => c.json({ key: push.key }));
  app.post('/api/push', async (c) => {
    const device = subscription.safeParse(await c.req.json().catch(() => null));
    if (!device.success) return c.json({ error: 'Not a push subscription.' }, 400);
    await push.add(device.data);
    return c.json({ ok: true });
  });
  app.post('/api/push/delete', async (c) => {
    push.remove((await c.req.json().catch(() => null))?.endpoint);
    return c.json({ ok: true });
  });

  // The speech models, which are on disk, downloading, or offered. The words of a take go through the same voice.
  app.get(`${VOICE_PATH}/models`, (c) => c.json(voice.models()));

  app.post(`${VOICE_PATH}/models/:id`, (c) => {
    try {
      return c.json(voice.download(c.req.param('id')));
    } catch (err) {
      return c.json({ error: (err as Error).message }, 404);
    }
  });

  app.post(`${VOICE_PATH}/models/:id/delete`, (c) => c.json(voice.remove(c.req.param('id'))));

  // The model dictation uses, once it is downloaded.
  app.post(`${VOICE_PATH}/model`, async (c) => {
    const { id } = await c.req.json().catch(() => ({}));
    if (typeof id !== 'string') return c.json({ error: 'Send a model id.' }, 400);
    const models = voice.pick(id);
    return models.picked === id ? c.json(models) : c.json({ error: 'Download that model first.' }, 409);
  });

  // A take starts empty; each piece is 16 kHz Int16 audio, and its answer is what was said so far. A take that
  // reached its limit says `over`, and the page stops recording.
  app.post(VOICE_PATH, (c) => {
    try {
      return c.json(voice.start());
    } catch (err) {
      return c.json({ error: (err as Error).message }, 409);
    }
  });

  app.post(`${VOICE_PATH}/:id`, async (c) => {
    const bytes = await c.req.arrayBuffer();
    if (bytes.byteLength % 2) return c.json({ error: 'Not 16 bit audio.' }, 400);
    try {
      return c.json(await voice.feed(c.req.param('id'), new Int16Array(bytes)));
    } catch (err) {
      return c.json({ error: (err as Error).message }, 404);
    }
  });

  app.post(`${VOICE_PATH}/:id/stop`, async (c) => {
    try {
      return c.json({ text: await voice.stop(c.req.param('id')) });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 404);
    }
  });

  app.post(`${VOICE_PATH}/:id/cancel`, (c) => {
    voice.cancel(c.req.param('id'));
    return c.json({ ok: true });
  });

  app.get('/api/providers', async (c) => c.json(await runner.providers()));

  // Adds a provider's `key`, or shows or hides its models in the picker (`hidden`). Keys go to OpenCode and are never
  // sent back.
  app.post('/api/providers/:id', async (c) => {
    const { key, hidden } = await c.req.json().catch(() => ({}));
    const id = c.req.param('id');
    if (typeof key === 'string' && key.trim()) await runner.connect(id, key.trim());
    else if (typeof hidden === 'boolean') runner.hide(id, hidden);
    else return c.json({ error: 'Send a key, or whether to hide it.' }, 400);
    return c.json(await runner.providers());
  });

  app.post('/api/providers/:id/delete', async (c) => {
    await runner.disconnect(c.req.param('id'));
    return c.json(await runner.providers());
  });

  app.post('/api/chats/:id/asks/:requestId', async (c) => {
    const { decision } = await c.req.json().catch(() => ({}));
    if (!DECISIONS.includes(decision)) return c.json({ error: 'Not an answer.' }, 400);
    const ok = await runner.answer(c.req.param('id'), c.req.param('requestId'), decision);
    return ok ? c.json({ ok }) : c.json({ error: 'Nothing waits for this answer.' }, 404);
  });

  app.post('/api/chats/:id/forms/:formId', async (c) => {
    const { answer } = await c.req.json().catch(() => ({}));
    if (!answer || typeof answer !== 'object') return c.json({ error: 'Not an answer.' }, 400);
    const ok = await runner.answerForm(c.req.param('id'), c.req.param('formId'), answer);
    return ok ? c.json({ ok }) : c.json({ error: 'Nothing waits for this answer.' }, 404);
  });

  app.post('/api/chats/:id/jobs/:job/cancel', async (c) => {
    const ok = await runner.cancelJob(c.req.param('id'), c.req.param('job'));
    return ok ? c.json({ ok }) : c.json({ error: 'Task is no longer running.' }, 404);
  });

  app.get('/api/chats/:id/jobs/:job/output', async (c) => {
    const output = await runner.shellOutput(c.req.param('id'), c.req.param('job'));
    return output === undefined ? c.json({ error: 'Command is no longer running.' }, 404) : c.json({ output });
  });

  app.on('POST', ['/api/chats/:id/stop', '/api/threads/:id/stop'], async (c) => {
    await runner.stop(c.req.param('id'));
    return c.json({ ok: true });
  });

  app.post('/api/threads/:id/wake', async (c) => {
    const args = await c.req.json();
    return c.json({ result: runner.schedule(c.req.param('id'), args) });
  });

  app.get(AUTOMATIONS_PATH, (c) => c.json(automations.list()));
  // For the CLI and MCP tools, with an access check. The web app uses the POST routes below. Methods of their own, so
  // an older server that does not check refuses the call.
  app.on(['PATCH', 'DELETE'], `${AUTOMATIONS_PATH}/:id`, async (c) => {
    const input = c.req.method === 'PATCH' ? await c.req.json() : undefined;
    const old = automations.find(c.req.param('id'));
    if (!old) return c.json({ error: 'Automation not found.' }, 404);
    const access = c.req.header('x-acobot-access');
    if (!isAccess(access) || (access !== old.access && (c.env?.peer || access === 'ask')))
      return c.json({ error: 'This automation requires matching access.' }, 403);
    if (c.req.method === 'DELETE') return c.json({ ok: automations.remove(old.id) });
    const fields = readAutomationFields({ ...old, ...input });
    return fields ? c.json(automations.edit(old.id, { ...old, ...fields })) : c.json({ error: NOT_AN_AUTOMATION }, 400);
  });
  app.post(AUTOMATIONS_PATH, async (c) => {
    const automation = await readAutomation(await c.req.json().catch(() => ({})), bots, pickable);
    return automation ? c.json(automations.add(automation)) : c.json({ error: NOT_AN_AUTOMATION }, 400);
  });

  app.post(`${AUTOMATIONS_PATH}/:id`, async (c) => {
    const old = automations.find(c.req.param('id'));
    if (!old) return c.json({ error: 'Automation not found.' }, 404);
    const automation = await readAutomation(await c.req.json().catch(() => ({})), bots, pickable, old);
    return automation ? c.json(automations.edit(old.id, automation)) : c.json({ error: NOT_AN_AUTOMATION }, 400);
  });

  app.post(`${AUTOMATIONS_PATH}/:id/delete`, (c) =>
    automations.remove(c.req.param('id')) ? c.json({ ok: true }) : c.json({ error: 'Automation not found.' }, 404),
  );

  // Runs it right now, whatever its schedule says, also while it is paused.
  app.post(`${AUTOMATIONS_PATH}/:id/run`, async (c) => {
    const automation = automations.find(c.req.param('id'));
    return automation ? c.json(await automations.run(automation)) : c.json({ error: 'Automation not found.' }, 404);
  });

  // The browser sends one file as the whole request body, with its name in `x-file-name`.
  const tooBig = bodyLimit({
    maxSize: FILE_MAX_BYTES,
    onError: (c) => c.json({ error: 'A file can be 50MB at most.' }, 413),
  });
  app.post(FILES_PATH, tooBig, async (c) => {
    const name = decodeURIComponent(c.req.header('x-file-name') ?? '');
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (!bytes.length) return c.json({ error: 'The file is empty.' }, 400);
    return c.json(files.save(name, bytes));
  });

  // Uploads are downloaded, never shown as a page, so a file cannot run as part of this site.
  app.get(`${FILES_PATH}/:id`, (c) => {
    const file = files.find(c.req.param('id'));
    if (!file) return c.json({ error: 'File not found.' }, 404);
    const image = imageType(file.name);
    return c.body(readFileSync(file.path), 200, {
      'content-type': image ?? 'application/octet-stream',
      'content-disposition': `${image ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=31536000, immutable',
    });
  });

  // A file a bot shows in a reply. It may change while the bot works, so the browser asks again each time.
  app.get('/api/shown', (c) => {
    const shown = findShown(home, c.req.query('path'), uploads);
    if (!shown) return c.json({ error: 'File not found.' }, 404);
    let fd: number | undefined;
    try {
      // Read from the open file at the size checked now, so a file that grows while the bot writes it is not
      // read past the cap.
      fd = openSync(shown.file, 'r');
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > SHOWN_MAX_BYTES) return c.json({ error: 'File not found.' }, 404);
      const bytes = Buffer.alloc(stat.size);
      const read = readSync(fd, bytes, 0, stat.size, 0);
      return c.body(bytes.subarray(0, read), 200, {
        'content-type': shown.type,
        'content-security-policy': shown.csp,
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-cache',
      });
    } catch {
      // It was replaced or removed between the check and the read.
      return c.json({ error: 'File not found.' }, 404);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  });

  // An artifact, from the copy acobot keeps. `?pick` is for the panel, where its elements can be commented on.
  app.get(`${ARTIFACTS_PATH}/:id`, (c) => {
    const page = artifacts.page(c.req.param('id'), c.req.query('pick') !== undefined);
    if (page === null) return c.json({ error: 'Artifact not found.' }, 404);
    return c.body(page, 200, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': PAGE,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-cache',
    });
  });
  app.use(`${ARTIFACTS_PATH}/:id/*`, async (c, next) => {
    if (!artifacts.get(c.req.param('id'))) return c.json({ error: 'Artifact not found.' }, 404);
    await next();
  });
  app.post(`${ARTIFACTS_PATH}/:id/comments`, async (c) => {
    const comment = newComment.safeParse(await c.req.json().catch(() => null));
    if (!comment.success) return c.json({ error: 'Needs a comment and the element it is about.' }, 400);
    artifacts.comment(c.req.param('id'), comment.data);
    return c.json({ ok: true });
  });
  app.post(`${ARTIFACTS_PATH}/:id/comments/:comment/delete`, (c) => {
    artifacts.uncomment(c.req.param('id'), c.req.param('comment'));
    return c.json({ ok: true });
  });
  // All comments go to the chat that made the artifact, as one message. Not while the bot works: when that work is done
  // the page has changed, which would clear comments the bot has yet to read.
  app.post(`${ARTIFACTS_PATH}/:id/send`, (c) => {
    const id = c.req.param('id');
    const { chatId, comments } = artifacts.get(id)!;
    if (!comments.length) return c.json({ error: 'No comments to send.' }, 409);
    if (isBusy(runner.chat(chatId)!.status)) return c.json({ error: 'Send these once the bot is done.' }, 409);
    void runner.send(chatId, artifacts.batch(id));
    artifacts.sent(id);
    return c.json({ ok: true });
  });

  app.get(
    WS_PATH,
    upgradeWebSocket((c) => ({
      onOpen(_, ws) {
        if (c.req.query('ping') === '1') ws.send(PONG);
        hub.add(ws, !!c.env?.peer, {
          groups: c.req.query('groups') === '1',
          artifacts: c.req.query('artifacts') === '1',
        });
        hub.send(ws, {
          type: 'hello',
          chats: listChats(db),
          groups: runner.groups.list(),
          wakes: runner.wakes(),
          automations: c.env?.peer ? [] : automations.list(),
          utcOffset: -new Date().getTimezoneOffset(),
        });
        void runner.refreshWakes();
      },
      // A real open subscribes and checks the last event in the same turn. A preview neither
      // changes the subscription nor clears the unread badge.
      onMessage(message, ws) {
        if (message.data === PING) return ws.send(PONG);
        const event = JSON.parse(String(message.data)) as ClientEvent;
        if (event.type === 'touch') {
          const open = hub.opened(ws);
          if (open) runner.touched(open, event.ago);
          return;
        }
        const { chatId, preview, known, from } = event;
        if (!preview) hub.open(ws, chatId);
        if (!chatId) return;
        const live = runner.live(chatId);
        const chat = db.get<{ status: string; unread: number; version: number }>(sql`
          select status, unread, coalesce((select max(seq) from events where chat_id=${chatId}),0) as version from chats where id=${chatId}`);
        if (!chat) return;
        const idle = chat.status === 'idle' && !live.length;
        if (preview && !idle) return;
        // Ahead of the messages, so the cards in them can be drawn at once.
        if (!preview) {
          if (idle) artifacts.refresh(chatId);
          hub.send(ws, { type: 'artifacts', chatId, artifacts: artifacts.list(chatId) });
        }
        const version = idle && from === undefined ? chat.version : undefined;
        if (version === undefined || known !== version) {
          const range = Number.isSafeInteger(from) ? from : undefined;
          hub.send(ws, { type: 'items', chatId, preview, version, ...opening(db, chatId, live, range) });
        }
        if (!preview && chat.unread) runner.read(chatId);
      },
      onClose: (_, ws) => void hub.remove(ws),
    })),
  );

  // The built web app. A path that is not a file gets the app itself, which then shows the right screen.
  // Files outside assets/ keep their names across builds (index.html, the manifest, icons), so no-cache makes the
  // browser ask each time and an update shows on the next open. Names in assets/ change with every build.
  if (web) {
    const onFound = (path: string, c: Context) => {
      if (!path.includes('/assets/')) c.header('Cache-Control', 'no-cache');
    };
    app.all('/api/*', (c) => c.json({ error: 'Not found.' }, 404));
    app.use(serveStatic({ root: web, onFound }));
    app.get('*', serveStatic({ root: web, path: 'index.html', onFound }));
  }

  return { app, runner, automations, memory };
}

// A phone that lost its network never says so, and would count as looking at its chat until the connection times out.
// Browsers answer a ping by themselves, so one that did not answer the last one is gone. The wait is long because on a
// slow connection a ping queues behind the chats.
export function dropSilent(server: WebSocketServer, everyMs = 120000) {
  const asked = new WeakSet<WebSocket>();
  return setInterval(() => {
    for (const ws of server.clients) {
      if (asked.has(ws)) {
        ws.terminate();
        continue;
      }
      asked.add(ws);
      ws.once('pong', () => asked.delete(ws));
      ws.ping();
    }
  }, everyMs);
}

// Listens on localhost only. Tailscale sits in front of it.
export async function startServer(port: number, deps: Deps) {
  // The chat list and long chats are large on a slow phone connection. ws only looks at the threshold when each
  // message is compressed on its own.
  const perMessageDeflate = { serverNoContextTakeover: true, threshold: 4096 };
  const websocket = { server: new WebSocketServer({ noServer: true, perMessageDeflate }) };
  // The port comes first: creating the app marks chats that were busy as interrupted, and a second copy that finds
  // the port taken must not do that to the chats of the running one.
  let app: ReturnType<typeof createApp>['app'];
  const server = serve({ fetch: (...args) => app.fetch(...args), port, hostname: '127.0.0.1', websocket });
  await once(server, 'listening');
  const created = createApp(deps);
  app = created.app;
  const { runner, automations, memory } = created;
  const closeMachines = deps.machines?.start(app);
  const check = setInterval(() => {
    const now = Date.now();
    void automations.tick(now);
    void memory.tick(now);
  }, CHECK_MS);
  const wakes = setInterval(() => void runner.refreshWakes(), 5000);
  const pulse = dropSilent(websocket.server);
  return {
    port: (server.address() as AddressInfo).port,
    runner,
    automations,
    memory,
    close: () => {
      clearInterval(check);
      clearInterval(wakes);
      clearInterval(pulse);
      runner.close();
      closeMachines?.();
      server.close();
    },
  };
}
