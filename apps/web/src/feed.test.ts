import type { Chat, ClientEvent, Item, ServerEvent } from '@acobot/shared';
import { expect, test, vi } from 'vite-plus/test';
import { createFeed, mergeItems } from './feed';
import { catalog, chatSections, retryLists } from './store';
import { results } from './search';

const chat = (id: string, botId = 'bot'): Chat => ({
  engine: 'opencode',
  id,
  botId,
  title: 'Build ' + id,
  status: 'idle',
  preview: '',
  access: 'ask',
  model: '',
  reasoning: '',
  contextUsed: null,
  contextWindow: null,
  statusAt: 0,
  unread: false,
  failed: false,
  pinnedAt: null,
  updatedAt: 1,
  createdAt: 1,
  automationId: null,
  groupId: null,
});
const message = (text: string): Item => ({ kind: 'message', id: 'm', at: 42, by: 'bot', text });
const snapshot = (chatId: string, preview = false): ServerEvent => ({
  type: 'items',
  chatId,
  version: 3,
  items: [message('saved')],
  preview,
  before: 42,
  after: null,
});
function fixture() {
  const sent: ClientEvent[] = [];
  const feed = createFeed();
  feed.connect((event) => sent.push(event));
  feed.open('a');
  feed.receive(snapshot('a'), 100);
  return { feed, sent };
}

test('hover never switches the open chat, and a warm open subscribes with the known version', () => {
  const { feed, sent } = fixture();
  feed.preview({ ...chat('b'), status: 'working' });
  expect(sent).toHaveLength(1);
  feed.preview(chat('b'));
  expect(sent.at(-1)).toEqual({ type: 'open', chatId: 'b', preview: true });
  feed.receive(snapshot('b', true), 100);
  expect(feed.read('a')?.items).toEqual([message('saved')]);
  expect(feed.read('b')).toBeNull();
  feed.open('b');
  expect(sent.at(-1)).toEqual({ type: 'open', chatId: 'b', known: 3 });
  expect(feed.read('b')?.items).toEqual([message('saved')]);
  feed.receive({ type: 'item', chatId: 'a', item: message('late') }, 80);
  expect(feed.read('b')?.items).toEqual([message('saved')]);
  feed.reset();
  feed.connect((event) => sent.push(event));
  expect(sent.at(-1)).toEqual({ type: 'open', chatId: 'b', from: 42 });
});

test('stale, deleted, oversized and disconnected pages cannot paint on the next open', () => {
  const { feed } = fixture();
  for (const event of [
    { type: 'chat', chat: chat('a') },
    { type: 'deleted', id: 'a' },
  ] as const) {
    feed.receive(snapshot('a'), 100);
    feed.receive(event, 100);
    feed.open('a');
    expect(feed.read('a')).toBeNull();
  }
  feed.receive(snapshot('a'), 600000);
  feed.open('a');
  expect(feed.read('a')).toBeNull();
  feed.receive(snapshot('a'), 100);
  feed.reset();
  feed.open('a');
  expect(feed.read('a')).toBeNull();
});

test('stream chunks paint together, final text wins, and pending words cannot leak into a new chat', () => {
  const { feed } = fixture();
  let frame!: () => void;
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => {
    frame = fn;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  try {
    const tools = feed.tools('a');
    const paint = vi.fn();
    feed.subscribe(paint);
    const delta = (text: string) => feed.receive({ type: 'delta', chatId: 'a', itemId: 'm', text }, 100);
    delta(' a');
    delta('b');
    delta('c');
    expect(paint).not.toHaveBeenCalled();
    frame();
    expect(paint).toHaveBeenCalledTimes(1);
    expect(feed.read('a')?.items).toEqual([message('saved abc')]);
    delta('more');
    feed.receive({ type: 'item', chatId: 'a', item: message('final') }, 100);
    frame();
    expect(feed.read('a')?.items).toEqual([message('final')]);
    expect(feed.tools('a')).toBe(tools);
    delta('old');
    feed.open('b');
    feed.receive(snapshot('b'), 80);
    frame();
    expect(feed.read('b')?.items).toEqual([message('saved')]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('an updated live card wins when two windows overlap', () => {
  expect(mergeItems([message('before')], [message('after')])).toEqual([message('after')]);
});

test('model requests are shared and a late response cannot undo a settings edit', async () => {
  let resolve!: (v: string) => void;
  const load = vi.fn(
    () =>
      new Promise<string>((r) => {
        resolve = r;
      }),
  );
  const list = catalog('empty', load);
  const first = list.refresh();
  const second = list.refresh();
  expect(load).toHaveBeenCalledTimes(1);
  resolve('initial');
  await Promise.all([first, second]);
  expect(list.get()).toBe('initial');
  await list.refresh();
  expect(load).toHaveBeenCalledTimes(1);
  const next = list.refresh(true);
  list.set('updated');
  resolve('stale');
  await next;
  expect(list.get()).toBe('updated');
});

test('a list that failed says why and is asked for again on reconnect, and a later failure keeps what it had', async () => {
  const load = vi.fn<() => Promise<string>>().mockRejectedValue(Error('no connection'));
  const list = catalog('empty', load, (error) => error);
  const stop = list.subscribe(() => {});
  await list.refresh();
  expect(list.get()).toBe('no connection');
  load.mockResolvedValueOnce('models');
  retryLists();
  await list.refresh();
  expect(list.get()).toBe('models');
  await list.refresh(true);
  expect(list.get()).toBe('models');
  stop();
});

test('the picker finds titles and messages and drops stale results when switching bots or deleting a chat', () => {
  const chats = [chat('one'), chat('two', 'other')];
  const hits = chats.map((c) => ({ chatId: c.id, id: 'm', at: 1, by: 'bot' as const, snippet: 'Build now' }));
  expect(results(chats, 'bot', 'buil', hits)).toEqual([{ chat: chats[0] }, { chat: chats[0], hit: hits[0] }]);
  expect(results(chats.slice(1), '', 'NOW', hits)).toEqual([{ chat: chats[1], hit: hits[1] }]);
});

test('the artifacts of the open chat are kept through its messages and dropped on the next chat', () => {
  const { feed } = fixture();
  const artifacts = [{ id: 'x', title: 'Sales', version: 1, comments: [] }];
  const paint = vi.fn();
  feed.subscribe(paint);
  feed.receive({ type: 'artifacts', chatId: 'b', artifacts }, 80);
  expect(feed.artifacts('a')).toEqual([]);
  expect(paint).not.toHaveBeenCalled();
  feed.receive({ type: 'artifacts', chatId: 'a', artifacts }, 80);
  expect(paint).toHaveBeenCalledOnce();
  feed.receive(snapshot('a'), 100);
  // The same list each time, or React would redraw without end.
  expect(feed.artifacts('a')).toBe(artifacts);
  expect(feed.artifacts('b')).toEqual([]);
  feed.open('b');
  feed.open('a');
  expect(feed.artifacts('a')).toEqual([]);
});

test('pins are newest pin first and unpinning restores activity order without duplicates', () => {
  const a = { ...chat('a'), pinnedAt: 10 };
  const b = chat('b');
  const c = { ...chat('c'), pinnedAt: 20 };
  expect(chatSections([a, b, c])).toEqual({ pinned: [c, a], recent: [b] });
  expect(chatSections([chat('a'), b, c])).toEqual({ pinned: [c], recent: [chat('a'), b] });
});

test('a group takes one slot at its latest activity, or its latest pin, including across machines', () => {
  const local = { id: 'g', name: 'Cortex', createdAt: 50 };
  const remote = { ...local, id: 'work:g', createdAt: 2 };
  const a = { ...chat('a'), updatedAt: 10, groupId: local.id };
  const b = { ...chat('b'), updatedAt: 5 };
  const c = { ...chat('c'), groupId: local.id, pinnedAt: 20 };
  const empty = { ...remote, members: [], updatedAt: 2, pinnedAt: null };
  const grouped = { ...local, members: [c, a], updatedAt: 10, pinnedAt: 20 };
  expect(chatSections([a, b, c], [local, remote])).toEqual({ pinned: [grouped], recent: [b, empty] });
  const unpinned = { ...c, pinnedAt: null };
  expect(chatSections([a, b, unpinned], [local, remote])).toEqual({
    pinned: [],
    recent: [{ ...grouped, pinnedAt: null, members: [a, unpinned] }, b, empty],
  });
});
