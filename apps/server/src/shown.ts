// Files a bot shows in a reply, by writing `![name](path)` in a message. They can be anywhere on the machine.
import { realpathSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';

// The kinds a reply can show, and the CSP each one is served with. `sandbox` gives a page its own origin, with no
// access to the app, even when someone opens the address in a tab of its own.
export const PAGE =
  "sandbox allow-scripts allow-popups; default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'";
const STILL = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";
const KINDS: Record<string, { type: string; csp: string }> = {
  png: { type: 'image/png', csp: STILL },
  jpg: { type: 'image/jpeg', csp: STILL },
  jpeg: { type: 'image/jpeg', csp: STILL },
  gif: { type: 'image/gif', csp: STILL },
  webp: { type: 'image/webp', csp: STILL },
  svg: { type: 'image/svg+xml', csp: STILL },
  html: { type: 'text/html; charset=utf-8', csp: PAGE },
  htm: { type: 'text/html; charset=utf-8', csp: PAGE },
};

export const SHOWN_MAX_BYTES = 25 * 1024 * 1024;

// The file at `path` (absolute, or from `folder`) if it is a kind a reply may show once links are followed.
// Otherwise null. The kind comes from the file itself, so a link named `x.png` to notes or a database shows nothing.
// The name asked for must end in the same kind, so the browser can tell how to draw it from the address alone.
// Nothing in `hidden` is shown either: those are files uploaded from the message box. That is a convenience, not a
// security boundary, since the bot can read those files anyway; a copy or hard link outside the folder still shows.
export function findShown(folder: string, path: unknown, hidden: string) {
  if (typeof path !== 'string' || !path) return null;
  try {
    const file = realpathSync(resolve(folder, path));
    const asked = KINDS[extname(path).slice(1).toLowerCase()];
    const kind = KINDS[extname(file).slice(1).toLowerCase()];
    const stat = statSync(file);
    const isHidden = file.startsWith(realpathSync(hidden) + sep);
    return asked && kind && asked.type === kind.type && !isHidden && stat.isFile() && stat.size <= SHOWN_MAX_BYTES
      ? { file, ...kind }
      : null;
  } catch {
    return null;
  }
}
