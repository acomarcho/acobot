import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';

// Where tests put their folders. It has no links in it, as the server names files by where they really are.
// The folder macOS gives each user is too long for the path of a Unix socket, so /tmp is used there.
export const TEMP = realpathSync(process.platform === 'darwin' ? '/tmp' : tmpdir());
