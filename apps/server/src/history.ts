// Lets a bot find and work with other chats. acobot offers these tools to OpenCode (see runner.attach), and the
// model reaches them as acobot's tools (OpenCode 2.1 has it call them from its execute tool, as tools.acobot.<name>).
// The `history` table they search is kept by the triggers in drizzle/0007_history.sql.
import type { ClientMcpTool } from '@opencode/client/mcp';
import { eq, sql } from 'drizzle-orm';
import type { Chat, Item, NewChat, NewMessage } from '@acobot/shared';
import { listChats, type Db } from './db.ts';
import { chats } from './schema.ts';

const HITS = 10;
const READ = 20;
// read_chat cuts each text to this many characters, except the item it was asked to read around.
const CUT = 1000;

// When an item happened, as an ISO date and time.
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
For two-way exchanges, choose a chat with the same access. When you need a reply, ask the other chat to send its result back with send_message, then end your turn. The reply resumes this chat. Don't poll. When asked to reply back, send the result to the chat ID in the message and stop.`;

export function chatTools(
  db: Db,
  chatOf: (sessionId: string) => string | undefined,
  create: (body: Required<NewChat>, from: string) => Promise<Chat>,
  send: (id: string, message: NewMessage, from: string) => Promise<void>,
): ClientMcpTool[] {
  const find = (id: string) => db.select().from(chats).where(eq(chats.id, id)).get();
  function outgoing(session: string | undefined, text: unknown) {
    const id = session && chatOf(session);
    const from = id && find(id);
    if (!from) throw new Error('Calling chat not found.');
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
        },
        required: ['query'],
      },
      handler: (args, ctx) =>
        answer(
          searchChats(
            db,
            String(args.query ?? ''),
            ctx.sessionID ? chatOf(ctx.sessionID) : undefined,
            Number(args.limit) || HITS,
          ),
        ),
    },
    {
      name: 'read_chat',
      description: `Read part of a past chat, in order. Pass the item id from search_chats as "around" to read what happened near it; that item comes whole, other texts are cut at ${CUT} characters. Without "around" you get the end of the chat.`,
      inputSchema: {
        properties: {
          chat: { type: 'string', description: 'The chat id.' },
          around: { type: 'string', description: 'An item id in that chat.' },
          limit: { type: 'integer', minimum: 1, description: `How many items, at most. Default ${READ}.` },
        },
        required: ['chat'],
      },
      handler: (args) =>
        answer(
          readChat(
            db,
            String(args.chat ?? ''),
            args.around ? String(args.around) : undefined,
            Number(args.limit) || READ,
          ),
        ),
    },
    {
      name: 'list_chats',
      description: 'List acobot chats newest first, marking the current chat.',
      inputSchema: { properties: {} },
      handler: (_, ctx) => {
        const current = ctx.sessionID && chatOf(ctx.sessionID);
        return answer(
          listChats(db).map(({ id, title, status, botId, access }) => ({
            chat: id,
            title,
            status,
            botId,
            access,
            current: id === current,
          })),
        );
      },
    },
    {
      name: 'start_chat',
      description:
        'Start a separate acobot chat with this bot and its settings. Returns the new chat ID. Ask for a reply in the first message if needed.',
      inputSchema: { properties: { text: { type: 'string' } }, required: ['text'] },
      handler: async (args, ctx) => {
        const { from, message } = outgoing(ctx.sessionID, args.text);
        const { engine, botId, model, access, reasoning } = from;
        const made = await create({ ...message, engine, botId, model, access, reasoning }, from.id);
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
        const target = typeof args.chat === 'string' && find(args.chat);
        if (!target) throw new Error('Chat not found.');
        if (from.id === target.id) throw new Error('Cannot send to the same chat.');
        if (from.access === 'ask' && target.access === 'full')
          throw new Error('Ask first chats cannot message full access chats.');
        await send(target.id, message, from.id);
        return answer({ ok: true, canReply: from.access === target.access });
      },
    },
  ];
}
