// Lets a bot find and work with other chats. Every engine gets these tools: OpenCode through runner.attach, Claude Code
// and Codex when they are created. OpenCode 2.1 has the model call them from its execute tool, as tools.acobot.<name>.
// The `history` table they search is kept by the triggers in drizzle/0007_history.sql.
import type { ClientMcpTool } from '@opencode/client/mcp';
import { eq, sql } from 'drizzle-orm';
import {
  CHAT_TITLE_MAX,
  CRON_HELP,
  ENGINES,
  type Access,
  type Chat,
  type Engine,
  type Item,
  type Model,
  type NewMessage,
} from '@acobot/shared';
import { DEFAULT_BOT, listChats, type Db } from './db.ts';
import { chats } from './schema.ts';
import { readAutomationFields, type Automations } from './automations.ts';
import type { Machines } from './machines.ts';
import { GLOBAL, MAX_LINES, type Bots } from './bots.ts';
import { groupTools } from './group-tools.ts';
import type { Groups } from './groups.ts';
import { z } from 'zod';

const HITS = 10;
const READ = 20;
// read_chat cuts each text to this many characters, except the item it was asked to read around.
const CUT = 1000;

const when = (item: Item) => new Date(item.at).toISOString();
const who = (item: Item) => (item.kind === 'message' ? item.by : item.kind);

// The best match in each chat, best first, leaving out the chat `skip`. Every word counts on its own; an item that
// has more of them, or rarer ones, ranks higher.
export function searchChats(db: Db, query: string, skip: string | undefined, limit = HITS) {
  const words = query
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => `"${word.replaceAll('"', '""')}"`)
    .join(' OR ');
  if (!words) throw new Error('Give some words to search for.');
  // Ranking everything is quick; snippets are slow, so they are made for the best match of each chat only.
  const best = new Map<string, number>();
  for (const { seq, chatId } of db.all<{ seq: number; chatId: string }>(sql`
    SELECT rowid AS seq, chat_id AS chatId FROM history
    WHERE history MATCH ${words} AND chat_id IS NOT ${skip ?? null} ORDER BY rank`))
    if (best.size < limit && !best.has(chatId)) best.set(chatId, seq);
  if (!best.size) return [];
  const rows = db.all<{ seq: number; chatId: string; title: string; item: string; snippet: string }>(sql`
    SELECT h.rowid AS seq, h.chat_id AS chatId, c.title, e.item, snippet(history, 1, '', '', '…', 24) AS snippet
    FROM history h JOIN events e ON e.seq = h.rowid JOIN chats c ON c.id = h.chat_id
    WHERE history MATCH ${words} AND h.rowid IN ${[...best.values()]}`);
  return [...best.values()].map((seq) => {
    const { chatId, title, item, snippet } = rows.find((row) => row.seq === seq)!;
    const found: Item = JSON.parse(item);
    return { chat: chatId, title, item: found.id, at: when(found), by: who(found), snippet };
  });
}

// `limit` items of a chat in order: around the item `around` when given, else the last ones.
export function readChat(db: Db, chatId: string, around?: string, limit = READ) {
  const rows = db.all<{ title: string; item: string; text: string }>(sql`
    SELECT c.title, e.item, h.text FROM events e JOIN history h ON h.rowid = e.seq JOIN chats c ON c.id = e.chat_id
    WHERE e.chat_id = ${chatId}`);
  if (!rows.length) throw new Error('No chat with that id.');
  const items = rows
    .map((row) => ({ item: JSON.parse(row.item) as Item, text: row.text }))
    .sort((a, b) => a.item.at - b.item.at);
  const at = around ? items.findIndex((i) => i.item.id === around) : items.length;
  if (at < 0) throw new Error('No item with that id in this chat.');
  const start = Math.max(0, Math.min(at - Math.floor(limit / 2), items.length - limit));
  return {
    title: rows[0].title,
    items: items.slice(start, start + limit).map(({ item, text }) => ({
      item: item.id,
      at: when(item),
      by: who(item),
      text: item.id === around || text.length <= CUT ? text : `${text.slice(0, CUT)}…`,
    })),
  };
}

const answer = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });

export const chatInstructions = `Use acobot's list_chats to find chats, start_chat to start a separate conversation, and send_message to continue one. Each message starts a turn there and includes your chat ID.
For start_chat, follow the user’s engine choice. Otherwise prefer Codex (codex) for OpenAI models and Claude Code (claude) for Claude models. If the preferred engine is unavailable, use OpenCode (opencode). Check list_models for the engine on the target machine to get the model ID.
For another machine use list_machines, then pass machine to start_chat, list_chats, search_chats or the automation tools. Always pass the full machine:chat address of a remote chat to read_chat, send_message, rename_chat and delete_chat.
Use rename_chat when asked to rename a chat. Omit the chat ID for this conversation. Use delete_chat when asked to delete other chats.
Organize chats only when asked. Use list_groups, create_group, rename_group, move_chat and remove_chat_from_group. Omit chats to move yourself. Pass group to start_chat to start inside it. Groups belong to one machine; pass machine for remote groups. delete_group keeps chats unless explicitly asked to delete them too (deleteChats: true, includes yourself).
For two-way exchanges, choose a chat with the same access. When you need a reply, ask the other chat to send its result back with send_message, then end your turn. The reply resumes this chat. Don't poll. When asked to reply back, send the result to the chat ID in the message and stop.
For recurring chats in acobot's Automations tab, use acobot's list_automations, create_automation, edit_automation and delete_automation.`;

const engineField = {
  type: 'string',
  enum: Object.keys(ENGINES),
  description: 'Defaults to the current chat’s engine.',
};
const machineField = {
  type: 'string',
  description: 'Remote machine ID or SSH alias from list_machines. Omit for local.',
};
const automationId = { type: 'string', description: 'The id from list_automations.' };
const automationPath = (id: unknown) => `automations/${encodeURIComponent(String(id))}`;
const fields = {
  name: { type: 'string', description: 'Blank uses the first line of the message.' },
  text: { type: 'string', description: 'The message to send in a fresh chat each run.' },
  cron: { type: 'string', description: CRON_HELP },
  on: { type: 'boolean', description: 'False to pause, true to enable.' },
};

function automationFields(args: Record<string, unknown>) {
  const parsed = readAutomationFields(args);
  if (!parsed) throw new Error('Provide a message, a 5-field cron expression and a boolean for on.');
  return parsed;
}

export function readChatTitle(value: unknown) {
  const title = typeof value === 'string' ? value.trim() : '';
  return title.length <= CHAT_TITLE_MAX && !/[\r\n]/.test(title) ? title : '';
}

export function chatList(db: Db, current?: string) {
  return listChats(db).map(({ id, title, status, botId, access, groupId }) => ({
    chat: id,
    group: groupId,
    title,
    status,
    botId,
    access,
    current: id === current,
  }));
}

export function chatTools(
  db: Db,
  chatOf: (sessionId: string) => string | undefined,
  chatModels: (engine: unknown) => Promise<{ engine: Engine; models: Model[]; default: string }>,
  create: (
    message: NewMessage,
    from: Pick<Chat, 'id' | 'engine' | 'access' | 'botId'>,
    args: Record<string, unknown>,
  ) => Promise<Chat>,
  send: (id: string, message: NewMessage, from: string) => Promise<void>,
  rename: (id: string, title: string) => Chat | undefined,
  remove: (id: string) => Promise<boolean>,
  automations: Automations,
  groups: Groups,
  bots: Bots,
  machines?: Machines,
): ClientMcpTool[] {
  function remote(name: unknown) {
    const target = machines?.list().find((m) => m.id === name || m.host === name);
    if (!target || !machines) throw new Error('Machine not linked.');
    const { call, api } = machines;
    return {
      id: target.id,
      call: (route: string, body?: unknown) => call(target.id, route, body),
      api: (access: Access, route: string, body?: unknown, method?: string) =>
        api(target.id, access, route, body, method),
    };
  }
  // The machine and chat of a machine:chat address, or undefined for a chat of this machine.
  function remoteChat(value: unknown) {
    if (typeof value !== 'string' || !value.includes(':')) return;
    const [machine, chat] = value.split(':');
    const target = remote(machine);
    return { ...target, chat, address: `${target.id}:${chat}`, path: `threads/${encodeURIComponent(chat)}` };
  }
  const find = (id: string) => db.select().from(chats).where(eq(chats.id, id)).get();
  function caller(session: string | undefined) {
    const id = session && chatOf(session);
    const from = id && find(id);
    if (!from) throw new Error('Calling chat not found.');
    // All local and paired actions below derive their permissions from this row.
    groups.checkChat(from);
    return from;
  }
  // Another local chat, unless `from` may not touch it.
  function reach(from: { access: Access }, id: unknown, verb: string) {
    const target = typeof id === 'string' && find(id);
    if (!target) throw new Error('Chat not found.');
    if (from.access === 'ask' && target.access === 'full')
      throw new Error(`Ask first chats cannot ${verb} full access chats.`);
    return target;
  }
  function editable(session: string | undefined, id: unknown) {
    const from = caller(session);
    const job = typeof id === 'string' && automations.find(id);
    if (!job) throw new Error('Automation not found.');
    if (from.access === 'ask' && job.access === 'full')
      throw new Error('Ask first chats cannot change full access automations.');
    return job;
  }
  function outgoing(session: string | undefined, text: unknown) {
    const from = caller(session);
    if (typeof text !== 'string' || !text.trim()) throw new Error('Provide message text.');
    return { from, message: { text: text.trim(), files: [] } };
  }

  return [
    {
      name: 'search_chats',
      description:
        'Search your past chats with the user: what was said, and the commands and tools that ran, with their output. Give a few key words, not a sentence. Returns the best match in each chat, best first: the chat id, its title, the matching item id, when it was and a snippet.',
      inputSchema: {
        properties: {
          query: { type: 'string', description: 'Key words, like "cliproxyapi port".' },
          limit: { type: 'integer', minimum: 1, description: `How many chats, at most. Default ${HITS}.` },
          machine: machineField,
        },
        required: ['query'],
      },
      handler: async (args, ctx) => {
        const query = String(args.query ?? '');
        const limit = Number(args.limit) || HITS;
        if (args.machine !== undefined) {
          const target = remote(args.machine);
          const params = new URLSearchParams({ query, limit: String(limit) });
          const found = await target.api(caller(ctx.sessionID).access, `history?${params}`);
          const hits = z.array(z.looseObject({ chat: z.string() })).parse(found);
          return answer(hits.map((hit) => ({ ...hit, chat: `${target.id}:${hit.chat}` })));
        }
        return answer(searchChats(db, query, ctx.sessionID ? chatOf(ctx.sessionID) : undefined, limit));
      },
    },
    {
      name: 'read_chat',
      description: `Read part of a past chat, in order. Pass the item id from search_chats as "around" to read what happened near it; that item comes whole, other texts are cut at ${CUT} characters. Without "around" you get the end of the chat.`,
      inputSchema: {
        properties: {
          chat: { type: 'string', description: 'A chat ID or machine:chat address.' },
          around: { type: 'string', description: 'An item id in that chat.' },
          limit: { type: 'integer', minimum: 1, description: `How many items, at most. Default ${READ}.` },
        },
        required: ['chat'],
      },
      handler: async (args, ctx) => {
        const around = args.around ? String(args.around) : undefined;
        const limit = Number(args.limit) || READ;
        const target = remoteChat(args.chat);
        if (target) {
          const params = new URLSearchParams({ limit: String(limit), ...(around && { around }) });
          const chat = await target.api(caller(ctx.sessionID).access, `${target.path}?${params}`);
          return answer(z.object({ title: z.string(), items: z.array(z.unknown()) }).parse(chat));
        }
        return answer(readChat(db, String(args.chat ?? ''), around, limit));
      },
    },
    {
      name: 'save_memory',
      description: `Change one of your memory files, or make a new one: remove exact lines it has now, and add lines where the first removed line was, or at the end. To change a line, remove it and add the new one. Refused, with nothing saved, if a line to remove is not in the file or the file would go over ${MAX_LINES} lines, blank lines included. A file left empty is removed, except ${GLOBAL}.`,
      inputSchema: {
        properties: {
          file: { type: 'string', description: `A file in your memory folder, like ${GLOBAL} or ACME.md.` },
          remove: {
            type: 'array',
            items: { type: 'string' },
            description: 'Lines to take out, exactly as in the file.',
          },
          add: { type: 'array', items: { type: 'string' }, description: 'Lines to put in.' },
        },
        required: ['file'],
      },
      handler: (args, ctx) => {
        const bot = bots.get(caller(ctx.sessionID).botId);
        if (!bot) throw new Error('This chat has no bot.');
        const lines = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);
        return answer(bots.write(bot, String(args.file ?? ''), lines(args.remove), lines(args.add)));
      },
    },
    {
      name: 'list_machines',
      description: 'List directly paired machines for remote chats.',
      inputSchema: { properties: {} },
      handler: () => answer(machines?.list() ?? []),
    },
    {
      name: 'list_chats',
      description: 'List acobot chats newest first, marking the current chat.',
      inputSchema: { properties: { machine: machineField } },
      handler: async (args, ctx) => {
        if (args.machine !== undefined) {
          const target = remote(args.machine);
          const rows = z.array(z.looseObject({ chat: z.string() })).parse(await target.call('chats'));
          return answer(rows.map((row) => ({ ...row, chat: `${target.id}:${row.chat}` })));
        }
        const current = ctx.sessionID && chatOf(ctx.sessionID);
        return answer(chatList(db, current));
      },
    },
    ...Object.entries(groupTools).map(([name, schema]): ClientMcpTool => {
      const { properties, required } = z.toJSONSchema(schema);
      return {
        name,
        description: schema.description,
        inputSchema: { properties: { ...properties, machine: machineField }, required },
        handler: async ({ machine, ...args }, ctx) => {
          const from = caller(ctx.sessionID);
          if (machine !== undefined)
            return answer(await remote(machine).call('groups', { name, args, access: from.access }));
          return answer(await groups.run(name, args, from.access, from.id));
        },
      };
    }),
    {
      name: 'rename_chat',
      description: `Set a chat's title to one line of up to ${CHAT_TITLE_MAX} characters. Defaults to this chat. Ask first chats cannot rename Full access chats; remote chats need matching access.`,
      inputSchema: {
        properties: {
          title: { type: 'string' },
          chat: { type: 'string', description: 'Another chat ID or machine:chat address from list_chats.' },
        },
        required: ['title'],
      },
      handler: async (args, ctx) => {
        const from = caller(ctx.sessionID);
        const title = readChatTitle(args.title);
        if (!title) throw new Error(`Provide a one-line title of up to ${CHAT_TITLE_MAX} characters.`);
        const away = remoteChat(args.chat);
        if (away) {
          await away.api(from.access, `${away.path}/rename`, { title });
          return answer({ chat: away.address, title });
        }
        const target = args.chat === undefined ? from : reach(from, args.chat, 'rename');
        rename(target.id, title);
        return answer({ chat: target.id, title });
      },
    },
    {
      name: 'delete_chat',
      description:
        'Delete another acobot chat for good, stopping it if busy. Ask first chats cannot delete Full access chats; remote chats need matching access.',
      inputSchema: {
        properties: { chat: { type: 'string', description: 'A chat ID or machine:chat address from list_chats.' } },
        required: ['chat'],
      },
      handler: async (args, ctx) => {
        const from = caller(ctx.sessionID);
        const away = remoteChat(args.chat);
        if (away) {
          await away.call('delete', { chat: away.chat, access: from.access });
          return answer({ chat: away.address, deleted: true });
        }
        const target = reach(from, args.chat, 'delete');
        if (from.id === target.id)
          throw new Error('A chat cannot delete itself. The user can delete it from the chat list.');
        if (!(await remove(target.id))) throw new Error('Chat not found.');
        return answer({ chat: target.id, deleted: true });
      },
    },
    {
      name: 'list_models',
      description: 'List model IDs, names, supported reasoning levels and the default model for start_chat.',
      inputSchema: { properties: { engine: engineField, machine: machineField } },
      handler: async (args, ctx) => {
        const from = caller(ctx.sessionID);
        const chosen = args.engine ?? from.engine;
        if (args.machine !== undefined) return answer(await remote(args.machine).call('models', { engine: chosen }));
        const { engine, models, default: fallback } = await chatModels(chosen);
        return answer({
          engine,
          default: fallback,
          models: models.map(({ id, name, levels, speeds }) => ({ id, name, levels, speeds })),
        });
      },
    },
    {
      name: 'start_chat',
      description:
        'Start a separate acobot chat with this bot and access. Returns the new chat ID. Ask for a reply in the first message if needed.',
      inputSchema: {
        properties: {
          machine: machineField,
          group: { type: 'string', description: 'Start inside this group on the chosen machine.' },
          text: { type: 'string' },
          engine: engineField,
          model: {
            type: 'string',
            description: 'ID from list_models for that engine. Omit to use its default from Settings.',
          },
          reasoning: { type: 'string', description: 'Reasoning level supported by the model. Omit for its default.' },
          speed: { type: 'string', description: 'Codex speed ID from list_models. Omit for standard.' },
        },
        required: ['text'],
      },
      handler: async (args, ctx) => {
        const { from, message } = outgoing(ctx.sessionID, args.text);
        if (args.machine !== undefined) {
          const target = remote(args.machine);
          const made = z.object({ chat: z.string() }).parse(
            await target.call(args.group === undefined ? 'message' : 'group-message', {
              from: from.id,
              group: args.group,
              access: from.access,
              text: message.text,
              engine: args.engine ?? from.engine,
              model: args.model,
              reasoning: args.reasoning,
              speed: args.speed,
            }),
          );
          return answer({ chat: `${target.id}:${made.chat}` });
        }
        const made = await create(message, from, args);
        return answer({ chat: made.id });
      },
    },
    {
      name: 'send_message',
      description:
        'Send a message to another acobot chat by ID. Includes your chat ID. Ask first chats cannot send to Full access chats, even to reply.',
      inputSchema: { properties: { chat: { type: 'string' }, text: { type: 'string' } }, required: ['chat', 'text'] },
      handler: async (args, ctx) => {
        const { from, message } = outgoing(ctx.sessionID, args.text);
        const away = remoteChat(args.chat);
        if (away)
          return answer(
            await away.call('message', { chat: away.chat, from: from.id, access: from.access, text: message.text }),
          );
        const target = reach(from, args.chat, 'message');
        if (from.id === target.id) throw new Error('Cannot send to the same chat.');
        await send(target.id, message, from.id);
        return answer({ ok: true, canReply: from.access === target.access });
      },
    },
    {
      name: 'list_automations',
      description:
        'List acobot automations with messages and cron schedules on their computer’s clock. nextAt is Unix milliseconds or null when paused.',
      inputSchema: { properties: { machine: machineField } },
      handler: async (args, ctx) =>
        answer(
          args.machine === undefined
            ? automations.list()
            : await remote(args.machine).api(caller(ctx.sessionID).access, 'automations'),
        ),
    },
    {
      name: 'create_automation',
      description:
        'Schedule a recurring acobot chat with this bot, model, reasoning and access. Enabled by default. On another machine it uses that machine’s general bot and clock, and its defaults for a model, reasoning or speed it lacks.',
      inputSchema: { properties: { ...fields, machine: machineField }, required: ['text', 'cron'] },
      handler: async (args, ctx) => {
        const { engine, botId, model, reasoning, access, speed } = caller(ctx.sessionID);
        const job = { ...automationFields({ on: true, ...args }), engine, botId, model, reasoning, access, speed };
        if (args.machine === undefined) return answer(automations.add(job));
        const target = remote(args.machine);
        const catalog = z
          .object({
            default: z.string(),
            models: z.array(
              z.object({
                id: z.string(),
                levels: z.array(z.string()),
                speeds: z.array(z.object({ id: z.string() })).optional(),
              }),
            ),
          })
          .parse(await target.call('models', { engine }));
        if (!catalog.default) throw new Error(`${ENGINES[engine]} has no model to use on that machine.`);
        const same = catalog.models.find((m) => m.id === model);
        const picked = {
          model: same?.id ?? catalog.default,
          reasoning: same?.levels.find((level) => level === reasoning) ?? '',
          speed: same?.speeds?.find(({ id }) => id === speed)?.id ?? '',
          botId: DEFAULT_BOT.id,
        };
        return answer(await target.api(access, 'automations', { ...job, ...picked }));
      },
    },
    {
      name: 'edit_automation',
      description:
        'Change only the supplied fields of an acobot automation. Ask first chats cannot change Full access automations; remote ones need matching access.',
      inputSchema: { properties: { id: automationId, ...fields, machine: machineField }, required: ['id'] },
      handler: async ({ machine, ...args }, ctx) => {
        if (machine !== undefined) {
          const { id, ...changes } = args;
          const { access } = caller(ctx.sessionID);
          return answer(await remote(machine).api(access, automationPath(id), changes, 'PATCH'));
        }
        const job = editable(ctx.sessionID, args.id);
        return answer(automations.edit(job.id, { ...job, ...automationFields({ ...job, ...args }) }));
      },
    },
    {
      name: 'delete_automation',
      description:
        'Delete an acobot automation, keeping its chats. Ask first chats cannot delete Full access automations; remote ones need matching access.',
      inputSchema: { properties: { id: automationId, machine: machineField }, required: ['id'] },
      handler: async (args, ctx) => {
        if (args.machine !== undefined) {
          const { access } = caller(ctx.sessionID);
          return answer(await remote(args.machine).api(access, automationPath(args.id), undefined, 'DELETE'));
        }
        return answer({ ok: automations.remove(editable(ctx.sessionID, args.id).id) });
      },
    },
  ];
}
