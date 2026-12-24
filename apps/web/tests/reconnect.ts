// Breaks the network under the real app in a real browser, and times how long a phone would show nothing or old news.
//   pnpm --filter @acobot/web build && pnpm --filter @acobot/web test:reconnect [part of a case's name]
// CHROME picks the browser, SHOTS a folder for a picture of each case at its end.
//
// Chrome -> link (below) -> the real server, with a made-up history. Cutting the link does what a phone's VPN does.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, connect, type AddressInfo, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BOT, openDb, saveItem } from '../../server/src/db.ts';
import { chats } from '../../server/src/schema.ts';
import { startServer } from '../../server/src/server.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
mkdirSync(join(homedir(), 'acobot-work'), { recursive: true });
const home = mkdtempSync(join(homedir(), 'acobot-work', 'reconnect-'));

// The way between the phone and the server.
// `silent`: nothing arrives and nobody is told, like a VPN that lost its route. Connections from then stay dead for
// good, also once the link is back. `refused`: every connection fails at once, like a VPN that is switched off.
// `no socket`: pages and files arrive, but the socket for live changes never opens.
type Mode = 'up' | 'silent' | 'refused' | 'no socket';
async function openLink(to: number) {
  let mode: Mode = 'up';
  const pairs = new Set<{ phone: Socket; server?: Socket }>();
  const lost = new Set<Socket>();
  const listener = createServer((phone) => {
    if (mode === 'refused') return void phone.resetAndDestroy();
    const pair: { phone: Socket; server?: Socket } = { phone };
    pairs.add(pair);
    phone.on('error', () => {});
    phone.on('close', () => (pairs.delete(pair), pair.server?.destroy()));
    if (mode === 'silent') return void phone.resume();
    const server = (pair.server = connect(to, '127.0.0.1'));
    server.on('error', () => phone.destroy());
    server.on('close', () => pair.server && phone.destroy());
    server.pipe(phone);
    phone.once('data', (first) => {
      if (mode === 'no socket' && /^upgrade: websocket/im.test(String(first))) return void phone.resume();
      server.write(first);
      phone.pipe(server);
    });
  });
  await new Promise<void>((r) => listener.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(listener.address() as AddressInfo).port}`,
    set(next: Mode) {
      mode = next;
      for (const pair of next === 'up' || next === 'no socket' ? [] : pairs) {
        const { phone, server } = pair;
        if (next === 'refused') phone.resetAndDestroy();
        else if (server) {
          // Neither end is told. The server gives up on it by itself.
          pair.server = undefined;
          phone.unpipe().resume();
          server.unpipe().resume();
          lost.add(server);
        }
      }
    },
    close() {
      for (const { phone } of pairs) phone.destroy();
      for (const server of lost) server.destroy();
      listener.close();
    },
  };
}

// Chrome's debug protocol, over the one socket Node already has.
async function openChrome() {
  const child = spawn(
    process.env.CHROME ?? 'google-chrome',
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${join(home, 'chrome')}`,
      '--no-first-run',
      '--disable-backgrounding-occluded-windows',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const url = await new Promise<string>((resolve, reject) => {
    let log = '';
    child.on('error', reject);
    child.on('exit', () => reject(Error('Chrome stopped: ' + log)));
    child.stderr.on('data', (data) => {
      const found = /ws:\S+/.exec((log += data));
      if (found) resolve(found[0]);
    });
  });
  const ws = new WebSocket(url);
  await new Promise((r) => (ws.onopen = r));
  let last = 0;
  const waiting = new Map<number, { resolve: (x: any) => void; reject: (err: Error) => void }>();
  ws.onmessage = ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    if (!id) return;
    if (error) waiting.get(id)!.reject(Error(error.message));
    else waiting.get(id)!.resolve(result);
    waiting.delete(id);
  };
  const send = (method: string, params: object = {}, sessionId?: string) =>
    new Promise<any>((resolve, reject) => {
      waiting.set(++last, { resolve, reject });
      ws.send(JSON.stringify({ id: last, method, params, sessionId }));
    });
  return { send, close: () => (child.removeAllListeners('exit'), send('Browser.close').catch(() => {})) };
}
type Chrome = Awaited<ReturnType<typeof openChrome>>;

// One installed app: its own storage, and a window that can be thrown away and opened again.
async function openPhone(chrome: Chrome, base: string) {
  const { browserContextId } = await chrome.send('Target.createBrowserContext');
  let targetId = '';
  let session = '';
  const run = (method: string, params?: object) => chrome.send(method, params, session);
  const evaluate = async (expression: string) => {
    const { result } = await run('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    return result.value;
  };
  // Another tab in front hides the page, and freezing it is what Android does a while later.
  let front = '';
  const leave = async () => {
    ({ targetId: front } = await chrome.send('Target.createTarget', { url: 'about:blank', browserContextId }));
    await chrome.send('Target.activateTarget', { targetId: front });
    await run('Page.setWebLifecycleState', { state: 'frozen' });
  };
  return {
    evaluate,
    async open(path: string) {
      ({ targetId } = await chrome.send('Target.createTarget', {
        url: 'about:blank',
        browserContextId,
        newWindow: true,
      }));
      ({ sessionId: session } = await chrome.send('Target.attachToTarget', { targetId, flatten: true }));
      const size = { width: 412, height: 915, deviceScaleFactor: 1, mobile: true };
      await run('Emulation.setDeviceMetricsOverride', size);
      await run('Emulation.setTouchEmulationEnabled', { enabled: true });
      // Answers only once the page starts to arrive, which it may never do.
      void run('Page.navigate', { url: base + path }).catch(() => {});
    },
    // The person goes to another app, and comes back.
    leave,
    async comeBack() {
      await run('Page.setWebLifecycleState', { state: 'active' });
      await chrome.send('Target.activateTarget', { targetId });
      await chrome.send('Target.closeTarget', { targetId: front });
    },
    // Android needs the memory of an app nobody looks at. Coming back loads the page again.
    async discard() {
      await leave();
      await chrome.send('Target.closeTarget', { targetId });
    },
    // What a person can read on the screen right now.
    async text(): Promise<string> {
      const page = `location.protocol === 'http:' ? document.body?.innerText ?? '' : ''`;
      const read = evaluate(page).catch(() => '');
      return (await Promise.race([read, sleep(1000).then(() => '')])) ?? '';
    },
    async shot(file: string) {
      const picture = await Promise.race([run('Page.captureScreenshot'), sleep(3000)]);
      if (picture) writeFileSync(file, Buffer.from(picture.data, 'base64'));
    },
  };
}

const db = openDb(join(home, 'acobot.db'));
const server = await startServer(0, {
  db,
  home,
  uploads: join(home, 'uploads'),
  artifacts: join(home, 'artifacts'),
  bots: join(home, 'bots'),
  models: join(home, 'models'),
  push: join(home, 'push.json'),
  web: fileURLToPath(new URL('../dist', import.meta.url)),
});
function addChats(name: string) {
  const at = Date.now();
  for (let i = 0; i < 30; i++) {
    const id = `${name}-${i}`;
    const updatedAt = at - i * 60000;
    db.insert(chats)
      .values({
        id,
        botId: DEFAULT_BOT.id,
        sessionId: id,
        title: `${name} chat ${i}`,
        preview: 'Done.',
        access: 'ask',
        status: 'idle',
        createdAt: updatedAt,
        updatedAt,
      })
      .run();
    for (let n = 0; n < 20; n++)
      saveItem(db, id, {
        id: `${id}-${n}`,
        at: updatedAt - (20 - n) * 1000,
        kind: 'message',
        by: n % 2 ? 'bot' : 'user',
        text: `Message ${n} of ${id}`,
      } as never);
  }
}

type World = {
  phone: Awaited<ReturnType<typeof openPhone>>;
  link: Awaited<ReturnType<typeof openLink>>;
  // Fails unless `words` can be read within `seconds`.
  sees: (what: string, words: string, seconds: number) => Promise<void>;
  // Something changes on the server.
  rename: (more?: string) => Promise<unknown>;
  // The names of the first chats.
  first: string;
  second: string;
};
const LIST = 'Settings';
// Stands for the case's own news, since all of them share the server.
const NEWS = 'NEWS';

const CASES: Record<string, (w: World) => Promise<void>> = {
  'the link dies silently while reading, and a new one works at once': async ({ link, sees, rename }) => {
    link.set('silent');
    link.set('up');
    await rename();
    await sees('news arrives without a touch', NEWS, 25);
  },
  'coming back to the app after the link changed': async ({ phone, link, sees, rename }) => {
    await phone.leave();
    link.set('silent');
    link.set('up');
    await rename();
    await sleep(2000);
    await phone.comeBack();
    await sees('news arrives', NEWS, 6);
  },
  'the link is silent for 20 seconds, then back': async ({ link, sees, rename }) => {
    link.set('silent');
    await rename();
    await sleep(20000);
    link.set('up');
    await sees('news arrives', NEWS, 10);
  },
  'the link is off for 20 seconds, then back': async ({ phone, link, sees, rename }) => {
    link.set('refused');
    await rename();
    await sleep(20000);
    link.set('up');
    // What Android tells the page when a network appears.
    await phone.evaluate(`dispatchEvent(new Event('online'))`);
    await sees('news arrives', NEWS, 3);
  },
  'going back to the list while the link is silent': async ({ phone, link, sees, second }) => {
    link.set('silent');
    await phone.evaluate('history.back()');
    await sees('the list', second, 3);
  },
  'Android dropped the page, and the link is silent': async ({ phone, link, sees, rename, first, second }) => {
    link.set('silent');
    await phone.discard();
    await phone.open(`/?c=${first.replace(' chat ', '-')}`);
    await sees('the chat', `Message 19 of ${first.replace(' chat ', '-')}`, 6);
    await phone.evaluate(`document.querySelector('[aria-label=Back]').click()`);
    await sees('the list', second, 3);
    link.set('up');
    await rename();
    await sees('news once the link is back', NEWS, 12);
  },
  'Android dropped the page, and the link is off': async ({ phone, link, sees, rename }) => {
    // Left once before, so what it shows has to be from the last time.
    await phone.leave();
    await phone.comeBack();
    await rename();
    await sees('news before leaving', NEWS, 5);
    link.set('refused');
    await phone.discard();
    await phone.open('/');
    await sees('the list as it was left', NEWS, 6);
    link.set('up');
    await rename(' again');
    await sees('news once the link is back', NEWS + ' again', 12);
  },
  'the page loads but its socket never opens': async ({ phone, link, sees, rename, second }) => {
    await phone.discard();
    link.set('no socket');
    await rename();
    await phone.open('/');
    await sees('the list', second, 6);
    link.set('up');
    await sees('news once the socket opens', NEWS, 12);
  },
};

const chrome = await openChrome();
let failed = 0;
async function check([name, play]: [string, (w: World) => Promise<void>], n: number) {
  const link = await openLink(server.port);
  const phone = await openPhone(chrome, link.url);
  const prefix = `c${n}`;
  // In one go: saved one by one they take the disk half a minute.
  db.transaction(() => addChats(prefix));
  const steps: string[] = [];
  let ok = true;
  const sees: World['sees'] = async (what, words, seconds) => {
    const start = Date.now();
    words = words.replace(NEWS, `News for ${prefix}`);
    while (!(await phone.text()).includes(words)) {
      if (Date.now() - start > seconds * 1000) throw Error(`${what}: not within ${seconds}s`);
      await sleep(50);
    }
    steps.push(`${what}: ${((Date.now() - start) / 1000).toFixed(1)}s`);
  };
  const rename = async (more = '') => {
    const url = `http://127.0.0.1:${server.port}/api/chats/${prefix}-0/rename`;
    const response = await fetch(url, { method: 'POST', body: JSON.stringify({ title: `News for ${prefix}${more}` }) });
    if (!response.ok) throw Error(await response.text());
  };
  try {
    // A normal visit first: the list, then a chat.
    await phone.open('/');
    await sees('first visit', LIST, 10);
    await sees('first visit', `${prefix} chat 1`, 10);
    await sleep(1500);
    await phone.evaluate(
      `[...document.querySelectorAll('aside button')].find((x) => x.innerText.includes('${prefix} chat 0')).click()`,
    );
    await sees('open chat', `Message 19 of ${prefix}-0`, 5);
    await sleep(500);
    steps.length = 0;
    await play({ phone, link, sees, rename, first: `${prefix} chat 0`, second: `${prefix} chat 1` });
  } catch (err) {
    ok = false;
    failed++;
    steps.push((err as Error).message);
  }
  if (process.env.SHOTS) await phone.shot(join(process.env.SHOTS, `${n}-${ok ? 'pass' : 'fail'}.png`));
  console.log(`${ok ? 'pass' : 'FAIL'}  ${name}\n      ${steps.join('\n      ')}`);
  await phone.discard().catch(() => {});
  link.close();
}
if (process.env.SHOTS) mkdirSync(process.env.SHOTS, { recursive: true });
const wanted = Object.entries(CASES).filter(([name]) => name.includes(process.argv[2] ?? ''));
await Promise.all(wanted.map(check));
await chrome.close();
server.close();
await sleep(500);
rmSync(home, { recursive: true, force: true, maxRetries: 5 });
console.log(`${wanted.length - failed} of ${wanted.length} passed`);
process.exit(failed ? 1 : 0);
