import type { Chat } from '@acobot/shared';
import { expect, test, vi } from 'vite-plus/test';
import { createFeed, type Snapshot } from './feed';
import { loadSaved, save, type Saved } from './saved';

const rows = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) => rows.get(key) ?? null,
  setItem: (key: string, value: string) => void rows.set(key, value),
  removeItem: (key: string) => void rows.delete(key),
});
const hello: Saved['hello'] = {
  type: 'hello',
  chats: [{ id: 'a' } as Chat],
  groups: [],
  wakes: {},
  automations: [],
  utcOffset: 0,
};
const page = (text: string): Snapshot => ({
  type: 'items',
  chatId: 'a',
  items: [{ id: 'm', at: 1, kind: 'message', by: 'bot', text }],
  before: null,
  after: null,
});

test('the chat that was open is on screen again before the server answers, and is then asked for', () => {
  save({ hello, page: page('Hi') });
  const saved = loadSaved()!;
  expect(saved.hello).toEqual(hello);
  const feed = createFeed(saved.page);
  feed.open('a');
  expect(feed.read('a')?.items).toEqual(page('Hi').items);
  const send = vi.fn();
  feed.receive(hello, 0);
  feed.connect(send);
  expect(send).toHaveBeenCalledWith({ type: 'open', chatId: 'a' });
});

test('a very long chat is left out, and a broken save or one of another version is ignored', () => {
  save({ hello, page: page('x'.repeat(2_000_000)) });
  expect(loadSaved()).toEqual({ hello });
  rows.set('acobot:last', rows.get('acobot:last')!.replace('"version":1', '"version":0'));
  expect(loadSaved()).toBeUndefined();
  rows.set('acobot:last', '{"hello":');
  expect(loadSaved()).toBeUndefined();
});
