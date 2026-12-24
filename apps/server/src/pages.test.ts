import type { Item, Tool } from '@acobot/shared';
import { eq } from 'drizzle-orm';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { openDb, saveItem, loadItems } from './db.ts';
import { chats, events } from './schema.ts';
import { target } from './translate.ts';
import {
  activity,
  opening,
  page,
  pendingItems,
  searchMessages,
  titleItems,
  toolDetails,
  userMarkers,
} from './pages.ts';

function fixture() {
  const db = openDb(':memory:');
  onTestFinished(() => void db.$client.close());
  for (const [id, botId] of [
    ['a', 'acobot'],
    ['b', 'coding-agent'],
  ]) {
    db.insert(chats)
      .values({ id, botId, title: 'Example', sessionId: id, status: 'idle', access: 'ask', createdAt: 0, updatedAt: 0 })
      .run();
  }
  const save = (item: Item, chat = 'a') => saveItem(db, chat, item);
  return { db, save };
}
const card: Tool = { kind: 'tool', name: 'shell', detail: 'list', id: 'tool', at: 1, state: 'running', output: '' };
const message = (at: number, text = 'line ' + at): Item => ({
  id: 'msg:' + at,
  kind: 'message',
  at,
  by: at % 2 ? 'bot' : 'user',
  text,
});

test('jump markers cover earlier user turns even when the entire opening page is tools', () => {
  const { db, save } = fixture();
  for (let at = 1; at <= 400; at++) save(message(at));
  save(message(402, 'other chat'), 'b');
  save(message(200, 'x'.repeat(500)));
  for (let at = 401; at <= 460; at++) save({ ...card, at, id: 'tool' + at, state: 'done' });
  expect(opening(db, 'a', []).items.every((i) => i.kind === 'tool')).toBe(true);
  const markers = userMarkers(db, 'a');
  expect(markers).toHaveLength(200);
  expect(markers[99]).toEqual({ at: 200, id: 'msg:200', text: 'x'.repeat(120) });
  expect(markers.at(-1)?.at).toBe(400);
});

test('pages, adjacent search windows and reconnects keep the same ordered rows as replay', () => {
  const { db, save } = fixture();
  for (let at = 1; at <= 215; at++) save(message(at));
  save(message(32, 'edited'));
  const all = loadItems(db, 'a');
  const last = opening(db, 'a', []);
  expect(last.items).toEqual(all.slice(-48));
  expect(titleItems(db, 'a', 3)).toEqual(all.slice(0, 3));
  let read = last.items;
  let before = last.before;
  while (before !== null) {
    const previous = page(db, 'a', { before });
    read = [...previous.items, ...read];
    before = previous.before;
  }
  expect(read).toEqual(all);
  const mid = page(db, 'a', { around: 76 });
  expect(mid.items).toEqual(all.slice(52, 100));
  expect(page(db, 'a', { before: mid.before! }).items).toEqual(all.slice(4, 52));
  expect(page(db, 'a', { after: mid.after! }).items).toEqual(all.slice(100, 148));
  expect(opening(db, 'a', [], mid.before!).items).toEqual(all.slice(52));
  expect(page(db, 'a', { around: 215 }).after).toBeNull();
  expect(page(db, 'a', { around: 1 }).before).toBeNull();
});

test('closed cards cost only their summary, with output and nested children fetched by chat and id', () => {
  const { db, save } = fixture();
  const output = 'tool-only '.repeat(1800);
  const parent = { ...card, name: 'subagent' };
  save(parent);
  save({ ...parent, state: 'done', output });
  save({ ...card, parent: parent.id, id: 'child', at: 2, state: 'done', output: 'nested' });
  save({ ...card, id: 'inner', parent: 'child', at: 3, state: 'done', output: 'deeper' });
  save({ ...card, state: 'failed', output: 'different' }, 'b');
  const first = opening(db, 'a', []);
  expect(first.items).toEqual([{ ...parent, state: 'done', output: '', hasOutput: true, steps: 1 }]);
  expect(JSON.stringify(first).length).toBeLessThan(350);
  expect(activity(db, 'a')).toEqual(first.items);
  expect(toolDetails(db, 'a', card.id)).toMatchObject({
    output,
    children: [{ id: 'child', steps: 1, hasOutput: true, output: '' }],
  });
  expect(toolDetails(db, 'a', 'child')).toMatchObject({ output: 'nested', children: [{ id: 'inner' }] });
  expect(toolDetails(db, 'a', 'inner')?.output).toBe('deeper');
  expect(toolDetails(db, 'b', card.id)?.output).toBe('different');
  expect(toolDetails(db, 'b', 'child')).toBeUndefined();
  expect(searchMessages(db, 'nested')).toEqual([]);
  expect(pendingItems(db, 'a')).toEqual([]);
});

test('a long command stays whole while it runs, and is fetched like its output once it is done', () => {
  const { db, save } = fixture();
  const input = 'cd ~/work && '.repeat(100);
  const running: Tool = { ...card, ...target(input) };
  save(running);
  expect(opening(db, 'a', []).items).toEqual([running]);
  save({ ...running, state: 'done' });
  expect(opening(db, 'a', []).items).toEqual([{ ...card, detail: input.slice(0, 300), state: 'done', hasInput: true }]);
  expect(toolDetails(db, 'a', card.id)).toEqual({ input, output: '', children: [] });
  // One that fits has nothing more to fetch.
  save({ ...card, id: 'short', at: 2, state: 'done' });
  expect(opening(db, 'a', []).items[1]).toEqual({ ...card, id: 'short', at: 2, state: 'done' });
  expect(toolDetails(db, 'a', 'short')).toEqual({ output: '', children: [] });
});

test('old approvals, questions, running steps and a partial reply survive opening a long active chat', () => {
  const { db, save } = fixture();
  const waiting: Item = { ...card, ask: { state: 'pending', sessionId: 'other', requestId: 'permission' } };
  const form: Item = { kind: 'form', id: 'form', at: 2, formId: 'q', sessionId: 'sub', fields: [], state: 'pending' };
  save(waiting);
  save(form);
  save({ ...card, id: 'sub', at: 3, name: 'subagent' });
  save({ ...card, id: 'step', at: 4, parent: 'sub', state: 'done', output: 'older' });
  for (let at = 5; at < 125; at++) save(message(at));
  const live = message(125, 'working');
  const items = opening(db, 'a', [live]).items;
  expect(items.slice(0, 2)).toEqual([waiting, form]);
  expect(items[3]).toMatchObject({ id: 'step', hasOutput: true });
  expect(items.at(-1)).toEqual(live);
  save({ ...form, state: 'answered' });
  save({ ...waiting, state: 'done', ask: { ...waiting.ask!, state: 'once' } });
  expect(pendingItems(db, 'a').map((i) => i.id)).toEqual(['sub']);
  expect(opening(db, 'a', []).items.some((i) => i.id === 'form')).toBe(false);
});

test('search handles prefixes, pasted code, quotes, accents and edits, and excludes tools and deleted chats', () => {
  const { db, save } = fixture();
  save(message(1, 'Old answer'));
  save(message(1, 'words '.repeat(600) + 'Café src/main.ts build passed ' + 'later '.repeat(600)));
  save(message(2, 'Café src/main.ts build failed'), 'b');
  save({ ...card, state: 'done', output: 'old answer' });
  expect(searchMessages(db, 'old')).toEqual([]);
  const hits = searchMessages(db, '"cafe" src/main.ts bui');
  expect(hits.map((h) => h.chatId)).toEqual(['b', 'a']);
  expect(hits[1].snippet).toContain('Café src/main.ts build passed');
  expect(hits[1].snippet.length).toBeLessThan(185);
  expect(searchMessages(db, 'build', 'acobot').map((h) => h.id)).toEqual(['msg:1']);
  expect(searchMessages(db, '*** (": ')).toEqual([]);
  expect(searchMessages(db, 'build OR absent')).toEqual([]);
  db.delete(events).where(eq(events.chatId, 'a')).run();
  db.delete(chats).where(eq(chats.id, 'a')).run();
  expect(searchMessages(db, 'build').map((h) => h.chatId)).toEqual(['b']);
  expect(page(db, 'a').items).toEqual([]);
});

test('the bot filter applies before the message limit', () => {
  const { db, save } = fixture();
  save(message(1, 'match'));
  for (let at = 2; at < 100; at++) save(message(at, 'match'), 'b');
  expect(searchMessages(db, 'match')).toHaveLength(40);
  expect(searchMessages(db, 'match', 'acobot')).toMatchObject([{ chatId: 'a' }]);
});
