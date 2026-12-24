// What was on screen when the app was last left. Android drops an app it needs the memory of, and this fills the
// screen again before there is a connection.
import type { ServerEvent } from '@acobot/shared';
import type { Snapshot } from './feed';

export type Saved = { hello: Extract<ServerEvent, { type: 'hello' }>; page?: Snapshot };

const KEY = 'acobot:last';
// This file's name in assets/ changes with every build. What another build saved may miss parts this one needs.
const BUILD = import.meta.url;
// A browser keeps about 5 million characters for a site, and drafts need some of those.
const MAX = 2_000_000;

export function loadSaved(): Saved | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    return saved?.build === BUILD ? { hello: saved.hello, page: saved.page } : undefined;
  } catch {
    // Without it the app waits for the server, as on a first visit.
  }
}

export function save({ hello, page }: Saved) {
  try {
    const whole = JSON.stringify({ build: BUILD, hello, page });
    localStorage.setItem(KEY, whole.length > MAX ? JSON.stringify({ build: BUILD, hello }) : whole);
  } catch {
    // The browser will not save (private mode, a full disk). An older save would be about older chats.
    localStorage.removeItem(KEY);
  }
}
