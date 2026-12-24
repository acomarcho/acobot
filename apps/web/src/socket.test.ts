import { PING, PONG } from '@acobot/shared';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';
import { keepSocket } from './socket';

class FakeSocket {
  static all: FakeSocket[] = [];
  onopen?: (() => void) | null;
  onmessage?: ((message: { data: string }) => void) | null;
  onclose?: (() => void) | null;
  sent: string[] = [];
  closed = false;
  constructor() {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
}
const sockets = FakeSocket.all;
const page = Object.assign(new EventTarget(), { hidden: false });
const wake = () => page.dispatchEvent(new Event('visibilitychange'));
const receive = vi.fn();
const lost = vi.fn();
let stop: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('document', page);
  vi.stubGlobal('window', new EventTarget());
  stop = keepSocket('ws://test', receive, lost);
});
afterEach(() => {
  stop();
  sockets.length = 0;
  page.hidden = false;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function open(answers = true) {
  sockets.at(-1)!.onopen!();
  if (answers) sockets.at(-1)!.onmessage!({ data: PONG });
  sockets.at(-1)!.onmessage!({ data: 'hello' });
}

test('a quiet socket that answers is kept, and the answer is not passed on', () => {
  open();
  for (let i = 1; i < 4; i++) {
    vi.advanceTimersByTime(15000);
    expect(sockets[0].sent).toEqual(Array(i).fill(PING));
    sockets[0].onmessage!({ data: PONG });
  }
  expect(sockets).toHaveLength(1);
  expect(receive.mock.calls.map(([data]) => data)).toEqual(['hello']);
});

test('one that does not answer is replaced at once', () => {
  open();
  vi.advanceTimersByTime(15000 + 5000);
  expect(lost).toHaveBeenCalledOnce();
  expect(sockets[0].closed).toBe(true);
  vi.advanceTimersByTime(1);
  expect(sockets).toHaveLength(2);
});

test('coming back to the page asks right away, or tries again without waiting', () => {
  open();
  wake();
  expect(sockets[0].sent).toEqual([PING]);
  vi.advanceTimersByTime(3001);
  expect(sockets).toHaveLength(2);
  // Refused again and again: the wait grows, until someone comes back.
  for (let i = 0; i < 6; i++) {
    sockets.at(-1)!.onclose!();
    if (i < 5) vi.advanceTimersByTime(10000);
  }
  const tries = sockets.length;
  vi.advanceTimersByTime(5000);
  expect(sockets).toHaveLength(tries);
  wake();
  expect(sockets).toHaveLength(tries + 1);
  // Phones report a change of signal every few seconds. That leaves a slow try alone.
  vi.advanceTimersByTime(2500);
  wake();
  expect(sockets).toHaveLength(tries + 1);
});

test('an older server that never answers is not taken for dead', () => {
  open(false);
  vi.advanceTimersByTime(60000);
  wake();
  vi.advanceTimersByTime(60000);
  expect(sockets).toHaveLength(1);
});

test('one that opens and then brings nothing is replaced', () => {
  sockets[0].onopen!();
  vi.advanceTimersByTime(30001);
  expect(sockets).toHaveLength(2);
});

test('a slow connection gets the time it needs', () => {
  sockets[0].onopen!();
  sockets[0].onmessage!({ data: PONG });
  vi.advanceTimersByTime(25000);
  wake();
  sockets[0].onmessage!({ data: 'hello' });
  expect(sockets).toHaveLength(1);
  // A chat that takes 30 seconds to arrive holds up the answer too. The second try waits long enough.
  vi.advanceTimersByTime(20001);
  expect(sockets).toHaveLength(2);
  open();
  vi.advanceTimersByTime(24000);
  sockets[1].onmessage!({ data: 'chat' });
  expect(sockets).toHaveLength(2);
  expect(receive).toHaveBeenLastCalledWith('chat', sockets[1]);
});

test('a paired machine that is off is asked less and less often', () => {
  for (let i = 0; i < 6; i++) {
    sockets.at(-1)!.onopen!();
    sockets.at(-1)!.onmessage!({ data: PONG });
    sockets.at(-1)!.onclose!();
    if (i < 5) vi.advanceTimersByTime(10000);
  }
  const tries = sockets.length;
  vi.advanceTimersByTime(9000);
  expect(sockets).toHaveLength(tries);
});

test('one that never opens is given up', () => {
  vi.advanceTimersByTime(6001);
  expect(sockets[0].closed).toBe(true);
  expect(sockets).toHaveLength(2);
});

test('a hidden page asks nothing', () => {
  open();
  page.hidden = true;
  wake();
  vi.advanceTimersByTime(60000);
  expect(sockets[0].sent).toEqual([]);
  expect(sockets).toHaveLength(1);
});
