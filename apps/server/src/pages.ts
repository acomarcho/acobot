import {
  matcher,
  searchWord,
  wordsOf,
  type Item,
  type ChatPage,
  type MessageHit,
  type Tool,
  type ToolDetails,
  type UserMarker,
} from '@acobot/shared';
import { sql } from 'drizzle-orm';
import type { Db } from './db.ts';

const PAGE = 48;
const columns = sql`i.brief, (select count(*) from chat_items s where s.chat_id=i.chat_id and s.parent=i.id) as steps`;
type Row = { brief: string; steps: number };
function unpack({ brief, steps }: Row): Item {
  const item = JSON.parse(brief);
  if (steps) item.steps = steps;
  return item;
}

export function userMarkers(db: Db, chatId: string) {
  return db.all<UserMarker>(sql`select id, at, substr(coalesce(
    (select group_concat(value, char(10)) from json_each(brief, '$.batch.comments')), brief ->> 'text'), 1, 120) as text
    from chat_items
    where chat_id=${chatId} and parent is null and kind='message' and brief ->> 'by'='user' order by at`);
}

export function activity(db: Db, chatId: string) {
  return db
    .all<Row>(sql`select ${columns} from chat_items i where i.chat_id=${chatId}
    and i.parent is null and i.kind='tool' order by i.at`)
    .map(unpack);
}

export function toolDetails(db: Db, chatId: string, id: string): ToolDetails | undefined {
  const row = db.get<{ input: string | null; output: string }>(sql`select e.item ->> 'input' as input,
    e.item ->> 'output' as output from chat_items i join events e on e.seq=i.seq
    where i.chat_id=${chatId} and i.id=${id} and i.kind='tool'`);
  if (!row) return;
  const children = db
    .all<Row>(sql`select ${columns} from chat_items i where i.chat_id=${chatId}
    and i.parent=${id} and i.kind='tool' order by i.at`)
    .map(unpack) as Tool[];
  return { ...(row.input && { input: row.input }), output: row.output, children };
}

export function settledTool(db: Db, chatId: string, id: string): Tool | undefined {
  const row = db.get<{ item: string }>(sql`select e.item from chat_items i join events e on e.seq=i.seq
    where i.chat_id=${chatId} and i.id=${id} and i.kind='tool' and i.pending=0`);
  return row && JSON.parse(row.item);
}

export function pendingItems(db: Db, chatId: string) {
  return db
    .all<{ item: string }>(sql`select e.item from chat_items i join events e on e.seq=i.seq
    where i.chat_id=${chatId} and i.pending=1 order by i.at`)
    .map((row) => JSON.parse(row.item) as Item);
}

// Limit each kind separately so a burst of tools can't crowd messages out of the title prompt.
export function titleItems(db: Db, chatId: string, limit: number) {
  const first = (kind: 'message' | 'tool') =>
    db
      .all<{ brief: string }>(sql`select brief from chat_items where chat_id=${chatId} and kind=${kind}
    and parent is null order by at limit ${limit}`)
      .map((row) => JSON.parse(row.brief) as Extract<Item, { kind: 'message' | 'tool' }>);
  const messages = first('message');
  const end = messages[limit - 1]?.at ?? Infinity;
  return [...messages, ...first('tool').filter((tool) => tool.at < end)].sort((a, b) => a.at - b.at);
}

// Timestamps come from nextAt, which assigns a unique increasing time even within one millisecond.
// A search reads a small window in both directions. Page boundaries are exclusive.
export function page(
  db: Db,
  chatId: string,
  range: { before?: number; after?: number; around?: number; from?: number } = {},
): ChatPage {
  const { before, after, around, from } = range;
  const roots = sql`i.chat_id=${chatId} and i.parent is null`;
  const read = (where: ReturnType<typeof sql>, ascending: boolean, limit: number) =>
    db
      .all<Row>(
        sql`select ${columns} from chat_items i where ${roots} and ${where} order by i.at ${ascending ? sql`asc` : sql`desc`}, i.first_seq ${ascending ? sql`asc` : sql`desc`} limit ${limit}`,
      )
      .map(unpack);
  let items: Item[];
  if (around !== undefined) {
    items = [...read(sql`i.at<=${around}`, false, PAGE / 2).reverse(), ...read(sql`i.at>${around}`, true, PAGE / 2)];
  } else if (after !== undefined) items = read(sql`i.at>${after}`, true, PAGE);
  else if (from !== undefined) items = read(sql`i.at>=${from}`, true, -1);
  else items = read(sql`i.at<${before ?? Infinity}`, false, PAGE).reverse();
  const first = items[0]?.at,
    last = items.at(-1)?.at;
  return {
    items,
    before:
      first !== undefined && db.get(sql`select 1 from chat_items i where ${roots} and i.at<${first} limit 1`)
        ? first
        : null,
    after:
      last !== undefined &&
      (around !== undefined || after !== undefined) &&
      db.get(sql`select 1 from chat_items i where ${roots} and i.at>${last} limit 1`)
        ? last
        : null,
  };
}

export function opening(db: Db, chatId: string, live: Item[], from?: number) {
  const result = page(db, chatId, { from });
  // Active cards still need their previous steps so live updates and their counts stay in sync.
  const pending = pendingItems(db, chatId);
  if (!live.length && !pending.length) return result;
  const items = new Map(result.items.map((item) => [item.id, item]));
  for (const item of pending) {
    if (item.kind === 'tool' && item.name === 'subagent') {
      for (const child of toolDetails(db, chatId, item.id)?.children ?? []) items.set(child.id, child);
    }
    items.set(item.id, item);
  }
  for (const item of live) items.set(item.id, item);
  return { ...result, items: [...items.values()].sort((a, b) => a.at - b.at) };
}

export function searchMessages(db: Db, query: string, bot?: string) {
  const words = wordsOf(query);
  if (!words.length) return [];
  const match = words.map((w) => '"' + w + '"').join(' ') + '*';
  const matches = matcher(query);
  // Keep even very repetitive messages cheap to excerpt. SQLite's snippet scores every occurrence.
  const rows = db.all<MessageHit>(sql`select i.chat_id as chatId,i.id,i.at,i.brief ->> 'by' as "by",m.body as snippet
    from message_search m cross join chat_items i on i.first_seq=m.rowid
    where message_search match ${match}
      ${bot ? sql`and i.chat_id in (select id from chats where bot_id=${bot})` : sql``}
    order by m.rowid desc limit 40`);
  return rows.map((hit) => {
    const text = hit.snippet;
    if (text.length <= 180) return hit;
    let start = 0;
    for (const word of text.matchAll(searchWord))
      if (matches(word[0])) {
        start = Math.max(0, Math.min(word.index - 60, text.length - 180));
        break;
      }
    return {
      ...hit,
      snippet: (start ? '…' : '') + text.slice(start, start + 180) + (start + 180 < text.length ? '…' : ''),
    };
  });
}
