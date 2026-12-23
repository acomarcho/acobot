// Notifications on the user's devices, through Web Push: this server encrypts a note for one browser and hands it to
// that browser's push service (Google, Apple or Mozilla), which wakes the phone. The service cannot read the note.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { generateVAPIDKeys, sendNotification, type WebPushError } from 'web-push';
import { z } from 'zod';

// Where a browser wants its notes and what encrypts them, as the browser gives it. Whoever has one can reach that device.
export const subscription = z.object({
  endpoint: z.url({ protocol: /^https$/ }),
  keys: z.object({ p256dh: z.string(), auth: z.string() }),
});
type Subscription = z.infer<typeof subscription>;

// What web/public/sw.js shows. Pressing it opens `path`. It replaces an older note with the same path, and then makes a
// sound only when `alert`.
export type Note = { title: string; body: string; path: string; alert: boolean };

// Push services ask who is sending, as a link or an email address.
const SENDER = 'https://github.com/acomarcho/acobot';
// How long a push service keeps trying a phone that is off, in seconds.
const KEEP = 24 * 60 * 60;

// `file` holds the key that proves notes come from this server, and the devices. Only this account can read it.
export function openPush(file: string) {
  const state: { keys: ReturnType<typeof generateVAPIDKeys>; devices: Subscription[] } = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : { keys: generateVAPIDKeys(), devices: [] };
  function save(devices: Subscription[]) {
    state.devices = devices;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file + '.new', JSON.stringify(state), { mode: 0o600 });
    renameSync(file + '.new', file);
  }
  // A browser is tied to the key it was given, so the key is kept from the start.
  if (!existsSync(file)) save([]);

  const without = (endpoint: string) => state.devices.filter((d) => d.endpoint !== endpoint);
  async function deliver(device: Subscription, note: Note) {
    try {
      await sendNotification(device, JSON.stringify(note), {
        vapidDetails: { subject: SENDER, ...state.keys },
        TTL: KEEP,
        // No `topic`, which would keep only the newest note for a phone that is off: Google holds back a device's notes
        // that have one after 20 in a row.
        urgency: 'high',
        timeout: 10_000,
      });
    } catch (err) {
      const { statusCode, body, message } = err as WebPushError;
      // The user turned notifications off, or removed the app.
      if (statusCode === 404 || statusCode === 410) save(without(device.endpoint));
      throw new Error(`Could not send a notification: ${statusCode ? `${statusCode} ${body}` : message}`);
    }
  }

  return {
    key: state.keys.publicKey,
    // A new device gets a first note, so turning this on shows that it works, or fails there and then.
    async add(device: Subscription) {
      if (!state.devices.some((d) => d.endpoint === device.endpoint)) {
        const first = () =>
          deliver(device, {
            title: 'Notifications are on',
            body: 'Chats that finish, fail or need you show up here.',
            path: '/',
            alert: true,
          });
        // Google calls some brand new devices expired, and knows them a moment later.
        await first().catch(() => setTimeout(1000).then(first));
      }
      save([...without(device.endpoint), device]);
    },
    remove: (endpoint: string) => save(without(endpoint)),
    send(note: Note) {
      for (const device of state.devices) deliver(device, note).catch((err: Error) => console.error(err.message));
    },
  };
}
