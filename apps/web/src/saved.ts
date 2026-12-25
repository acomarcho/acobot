// What was on screen when the app was last left. Android drops an app it needs the memory of, and this fills the
// screen again before there is a connection.
import type { Machine, ServerEvent } from '@acobot/shared';
import type { Snapshot } from './feed';

// public/sw.js keeps the app's own files. Asked at every connection, since the last time may have been cut off. In
// development the files change all the time.
export function keepFiles() {
  if (import.meta.env.PROD) navigator.serviceWorker?.register('/sw.js').catch(() => {});
}

export type Saved = { hello: Extract<ServerEvent, { type: 'hello' }>; page?: Snapshot; machines?: Machine[] };

const KEY = 'acobot:last';
// Raise this when the app can no longer show what an older version saved. Missing new parts are fine: chats from an
// older paired machine miss them too.
const VERSION = 1;
// A browser keeps about 5 million characters for a site, and drafts need some of those.
const MAX = 2_000_000;

export function loadSaved(): Saved | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    return saved?.version === VERSION ? { hello: saved.hello, page: saved.page, machines: saved.machines } : undefined;
  } catch {
    // Without it the app waits for the server, as on a first visit.
  }
}

export function save({ hello, page, machines }: Saved) {
  try {
    const whole = JSON.stringify({ version: VERSION, hello, page, machines });
    localStorage.setItem(KEY, whole.length > MAX ? JSON.stringify({ version: VERSION, hello, machines }) : whole);
  } catch {
    // The browser will not save (private mode, a full disk). An older save would be about older chats.
    localStorage.removeItem(KEY);
  }
}
