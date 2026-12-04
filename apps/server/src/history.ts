// Lets a bot look things up in its other chats. acobot offers these tools to OpenCode (see runner.attach), and the
// model reaches them as acobot's tools (OpenCode 2.1 has it call them from its execute tool, as tools.acobot.<name>).
// They only read. The `history` table they search is kept by the triggers in drizzle/0007_history.sql.
import type { ClientMcpTool } from '@opencode/client/mcp';
import { sql } from 'drizzle-orm';
import type { Item } from '@acobot/shared';
import type { Db } from './db.ts';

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

// `chatOf` names the chat an OpenCode session belongs to, so a search leaves out the chat that is asking.
export const historyTools = (db: Db, chatOf: (sessionId: string) => string | undefined): ClientMcpTool[] => [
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
];
