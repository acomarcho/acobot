// The files public/sw.js keeps, so the app opens without a connection.
import { readFileSync } from 'node:fs';
import { expect, test, vi } from 'vite-plus/test';

const build = (n: number) => `<link href="/assets/index-${n}.css"><script src="/assets/index-${n}.js"></script>`;

// Runs the worker in front of a server that has one build.
function app() {
  const kept = new Map<string, Response>();
  const pathOf = (key: string) => new URL(key, 'https://a.b.ts.net').pathname;
  const cache = {
    match: async (key: string) => kept.get(pathOf(key))?.clone(),
    async put(key: string, response: Response) {
      if (state.full) throw new DOMException('Full', 'QuotaExceededError');
      kept.set(pathOf(key), response);
    },
    keys: async () => [...kept.keys()].map((path) => ({ url: 'https://a.b.ts.net' + path })),
    delete: async (key: string) => kept.delete(pathOf(key)),
  };
  const state = { html: build(1), network: 'up' as 'up' | 'off' | 'silent', stuck: '', full: false, down: false };
  const fetch = vi.fn(async (request: string | { url: string }) => {
    if (state.network === 'off') throw new TypeError('Failed to fetch');
    const path = pathOf(typeof request === 'string' ? request : request.url);
    if (state.network === 'silent' || path === state.stuck) return new Promise<Response>(() => {});
    if (state.down) return new Response('Bad Gateway', { status: 502, headers: { 'content-type': 'text/html' } });
    const file = path.startsWith('/assets/') && (state.html.includes(path) || path.includes('lazy'));
    // Like the real one: any path without a file gets the page.
    return new Response(file ? path : state.html, { headers: { 'content-type': file ? 'text/css' : 'text/html' } });
  });
  const on: Record<string, (event: object) => void> = {};
  const self = {
    addEventListener: (type: string, fn: (event: object) => void) => (on[type] = fn),
    location: { origin: 'https://a.b.ts.net' },
    skipWaiting: () => {},
  };
  new Function('self', 'caches', 'fetch', readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'))(
    self,
    { open: async () => cache },
    fetch,
  );
  async function get(path: string, mode = 'navigate') {
    let answer: Promise<Response> | undefined;
    const work: Promise<unknown>[] = [];
    on.fetch({
      request: { url: 'https://a.b.ts.net' + path, method: 'GET', mode },
      respondWith: (promise: Promise<Response>) => (answer = promise),
      waitUntil: (promise: Promise<unknown>) => work.push(promise),
    });
    const text = await (await answer)?.text();
    if (state.network === 'up') await Promise.all(work);
    return text;
  }
  const install = () =>
    new Promise((done, fail) => on.install({ waitUntil: (p: Promise<unknown>) => p.then(done, fail) }));
  return { state, kept, fetch, get, install };
}

test('after one visit the page and its files open with the network off or silent', async () => {
  const { state, get, install } = app();
  await install();
  state.network = 'off';
  expect(await get('/?c=some-chat')).toBe(build(1));
  expect(await get('/assets/index-1.js', 'cors')).toBe('/assets/index-1.js');
  vi.useFakeTimers();
  state.network = 'silent';
  const opened = get('/settings');
  await vi.advanceTimersByTimeAsync(2000);
  expect(await opened).toBe(build(1));
  vi.useRealTimers();
});

test('an update shows on the next open and replaces the older files', async () => {
  const { state, kept, get, install } = app();
  await install();
  await get('/assets/lazy-1.js', 'no-cors');
  await get('/');
  expect([...kept.keys()].sort()).toEqual(['/', '/assets/index-1.css', '/assets/index-1.js', '/assets/lazy-1.js']);
  state.html = build(2);
  expect(await get('/')).toBe(build(2));
  expect([...kept.keys()].sort()).toEqual(['/', '/assets/index-2.css', '/assets/index-2.js']);
});

test('an update cut off halfway shows the older app, which stays whole', async () => {
  const { state, kept, get, install } = app();
  await install();
  await get('/assets/lazy-1.js', 'no-cors');
  state.html = build(2);
  state.stuck = '/assets/index-2.js';
  vi.useFakeTimers();
  const opened = get('/');
  await vi.advanceTimersByTimeAsync(2000);
  vi.useRealTimers();
  state.network = 'off';
  void opened;
  expect(await get('/')).toBe(build(1));
  expect(await get('/assets/index-1.js', 'cors')).toBe('/assets/index-1.js');
  expect(kept.has('/assets/lazy-1.js')).toBe(true);
  // Next time all of it arrives.
  state.network = 'up';
  state.stuck = '';
  expect(await get('/')).toBe(build(2));
});

test('a server that is down leaves what was kept alone, and an install cut off fails so it is tried again', async () => {
  const { state, get, install } = app();
  state.network = 'off';
  await expect(install()).rejects.toThrow();
  state.network = 'up';
  await install();
  state.down = true;
  await expect(install()).rejects.toThrow();
  expect(await get('/')).toBe(build(1));
  expect(await get('/assets/index-1.js', 'cors')).toBe('/assets/index-1.js');
});

test('a full disk does not stop the app', async () => {
  const { state, kept, get, install } = app();
  state.full = true;
  await install();
  expect(await get('/')).toBe(build(1));
  expect(await get('/assets/index-1.js', 'cors')).toBe('/assets/index-1.js');
  expect(kept.size).toBe(0);
});

test('the page is never kept as a file, and what bots made and the API are left alone', async () => {
  const { kept, get } = app();
  await get('/assets/gone.js', 'no-cors');
  expect(kept.size).toBe(0);
  expect(await get('/api/artifacts/a')).toBeUndefined();
  expect(await get('/api/chats', 'cors')).toBeUndefined();
});
