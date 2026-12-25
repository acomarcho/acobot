import type { Chat, Item, ServerEvent } from '@acobot/shared';
import { expect, test, vi } from 'vite-plus/test';
import { createFeed, type Snapshot } from './feed';
import { loadSaved, save, type Saved } from './saved';

const rows = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) => rows.get(key) ?? null,
  setItem: (key: string, value: string) => void rows.set(key, value),
  removeItem: (key: string) => void rows.delete(key),
});
const hello: ServerEvent & Saved['hello'] = {
  type: 'hello',
  chats: [],
  groups: [],
  wakes: {},
  automations: [],
  utcOffset: 0,
};
const page = (chatId: string, text = 'Hi'): Snapshot => ({
  type: 'items',
  chatId,
  version: 3,
  items: [{ id: 'm', at: 42, kind: 'message', by: 'bot', text } as Item],
  before: 42,
  after: null,
});
// A chat of this machine and one of the paired machine were read, and `open` is on screen.
function visit(open: string) {
  const send = vi.fn();
  const feed = createFeed();
  // What the page does with the hello of a machine.
  const greet = (owner: string) => {
    feed.connect(send, owner);
    feed.receive(hello, 100);
  };
  greet('');
  greet('laptop');
  for (const id of ['mine', 'laptop:far', open]) {
    feed.open(id);
    feed.receive(page(id), 100);
  }
  send.mockClear();
  return { feed, send, greet };
}

test.each([
  { open: 'mine', other: 'laptop', kept: 'laptop:far', owner: '' },
  { open: 'laptop:far', other: '', kept: 'mine', owner: 'laptop' },
])('with $open open, only the hello of its own machine loads it again', ({ open, other, kept, owner }) => {
  const { feed, send, greet } = visit(open);
  greet(other);
  expect(send).not.toHaveBeenCalled();
  // The other machine may have changed its chats while it was away. This one did not go away.
  feed.open(kept);
  expect(send).toHaveBeenLastCalledWith({ type: 'open', chatId: kept, known: undefined });
  feed.open(open);
  expect(send).toHaveBeenLastCalledWith({ type: 'open', chatId: open, known: 3 });

  feed.receive(page(kept), 100);
  send.mockClear();
  greet(owner);
  expect(send.mock.calls).toEqual([[{ type: 'open', chatId: open, from: 42 }]]);
  feed.open(kept);
  expect(send).toHaveBeenLastCalledWith({ type: 'open', chatId: kept, known: 3 });
  feed.open(open);
  expect(send).toHaveBeenLastCalledWith({ type: 'open', chatId: open, known: undefined });
});

test('the paired machines are saved, also when the chat is too long to be, and an older save has none', () => {
  const machines = [{ id: 'laptop', host: 'work' }];
  save({ hello: { ...hello, chats: [{ id: 'mine' } as Chat] }, page: page('mine'), machines });
  expect(loadSaved()?.machines).toEqual(machines);
  save({ hello, page: page('mine', 'x'.repeat(2_000_000)), machines });
  expect(loadSaved()).toEqual({ hello, machines });
  rows.set('acobot:last', JSON.stringify({ version: 1, hello, page: page('mine') }));
  expect(loadSaved()).toEqual({ hello, page: page('mine') });
});
