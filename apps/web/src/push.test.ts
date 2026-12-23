// Notifications in the browser: what the service worker does with a note, when the control is offered, and when a
// page says someone is at it.
import { readFileSync } from 'node:fs';
import { afterEach, expect, test, vi } from 'vite-plus/test';
import { watchTouch } from './presence';
import { obstacle } from './push';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// Runs public/sw.js, and gives back a way to send it an event and what it did.
function worker(windows: object[] = []) {
  const on: Record<string, (event: object) => void> = {};
  const showNotification = vi.fn(async () => {});
  const openWindow = vi.fn(async () => {});
  const self = {
    addEventListener: (type: string, fn: (event: object) => void) => (on[type] = fn),
    registration: { showNotification },
    clients: { matchAll: async () => windows, openWindow },
  };
  new Function('self', readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'))(self);
  const send = async (type: string, event: object) => {
    let work: unknown;
    on[type]({ ...event, waitUntil: (promise: unknown) => (work = promise) });
    await work;
  };
  return { send, showNotification, openWindow };
}

test('a push shows its note, in place of the older one about the same chat', async () => {
  const { send, showNotification } = worker();
  const note = { title: 'Fix the test', body: 'Done.', path: '/?c=a', alert: false };
  await send('push', { data: { json: () => note } });
  expect(showNotification).toHaveBeenCalledWith(
    'Fix the test',
    expect.objectContaining({ body: 'Done.', tag: '/?c=a', renotify: false, data: '/?c=a' }),
  );
});

test('pressing a note goes to its chat in the open window, or opens one', async () => {
  const notification = { data: '/?c=a', close: vi.fn() };
  const open = { postMessage: vi.fn(), focus: vi.fn(async () => {}) };
  const running = worker([open]);
  await running.send('notificationclick', { notification });
  expect(open.postMessage).toHaveBeenCalledWith('/?c=a');
  expect(open.focus).toHaveBeenCalled();
  expect(running.openWindow).not.toHaveBeenCalled();
  const closed = worker();
  await closed.send('notificationclick', { notification });
  expect(closed.openWindow).toHaveBeenCalledWith('/?c=a');
  expect(notification.close).toHaveBeenCalledTimes(2);
});

test('the control gives way to a hint where notifications cannot work', () => {
  const browser = (secure: boolean, permission?: string, navigator: object = {}) => {
    vi.stubGlobal('isSecureContext', secure);
    vi.stubGlobal('window', permission ? { PushManager: {}, Notification: {} } : {});
    vi.stubGlobal('Notification', { permission });
    vi.stubGlobal('navigator', { userAgent: '', serviceWorker: {}, ...navigator });
    return obstacle();
  };
  expect(browser(true, 'default')).toBeUndefined();
  expect(browser(true, 'granted')).toBeUndefined();
  expect(browser(true, 'denied')).toContain('Blocked');
  expect(browser(false, 'default')).toContain('HTTPS');
  expect(browser(true)).toBe('This browser cannot do this');
  // Safari on a phone or tablet has none of it until the app is on the Home Screen.
  expect(browser(true, undefined, { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X)' })).toContain(
    'Home Screen',
  );
  expect(browser(true, undefined, { platform: 'MacIntel', maxTouchPoints: 5 })).toContain('Home Screen');
});

test('a touch is reported within seconds and once, and hiding the page at once', () => {
  vi.useFakeTimers();
  const page = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', page);
  const said: (number | null)[] = [];
  const watch = watchTouch((ago) => said.push(ago));
  const hide = (hidden: boolean) => {
    page.hidden = hidden;
    page.dispatchEvent(new Event('visibilitychange'));
  };
  // Opening the page is a touch, and leaving it alone says nothing more.
  vi.advanceTimersByTime(20_000);
  expect(said).toEqual([5000]);
  vi.advanceTimersByTime(2000);
  page.dispatchEvent(new Event('keydown'));
  vi.advanceTimersByTime(3000);
  expect(said.splice(0)).toEqual([5000, 3000]);
  hide(true);
  vi.advanceTimersByTime(20_000);
  watch.flush(true);
  expect(said.splice(0)).toEqual([null]);
  hide(false);
  expect(said.splice(0)).toEqual([0]);
  // A chat opened from here is one they are at, also without another touch.
  vi.advanceTimersByTime(1000);
  watch.flush(true);
  expect(said.splice(0)).toEqual([1000]);
  // A touch right before leaving is told first, so they are known to have seen what was there.
  page.dispatchEvent(new Event('pointermove'));
  vi.advanceTimersByTime(1000);
  hide(true);
  expect(said.splice(0)).toEqual([1000, null]);
  watch.stop();
  page.dispatchEvent(new Event('keydown'));
  vi.advanceTimersByTime(20_000);
  expect(said).toEqual([]);
});
