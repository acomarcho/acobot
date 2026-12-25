import { readFileSync, statSync } from 'node:fs';
import { expect, test, vi } from 'vite-plus/test';
import { allowed } from './machines.ts';
import { openPush } from './push.ts';
import { MODEL, until, withPhone, settle } from './fixtures/harness.ts';

test('devices survive a restart, are private to this account, and leave the list when gone or turned off', async () => {
  const { base, post, service, phone, file } = await withPhone('chat');
  const saved = () => JSON.parse(readFileSync(file, 'utf8'));
  expect(statSync(file).mode & 0o777).toBe(0o600);
  // The page gets the public key and nothing else.
  expect(await (await fetch(base + '/api/push')).json()).toEqual({ key: saved().keys.publicKey });
  const again = openPush(file);
  expect(again.key).toBe(saved().keys.publicKey);

  // Sending it again changes nothing. A second phone joins.
  await post('/api/push', phone.subscription);
  const other = service.phone();
  await post('/api/push', other.subscription);
  expect(phone.notes).toEqual([]);
  expect(saved().devices).toEqual([phone.subscription, other.subscription]);

  // The app is gone from the first phone, and the second one's service has a bad moment.
  phone.status = 410;
  other.status = 500;
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await post('/api/chats', { text: 'say hi', access: 'ask', model: MODEL });
  await until(() => log.mock.calls.length === 2);
  // A subscription is a secret, so the log does not name it.
  expect(JSON.stringify(log.mock.calls)).not.toContain('/send/');
  log.mockRestore();
  expect(saved().devices).toEqual([other.subscription]);

  await post('/api/push/delete', { endpoint: other.subscription.endpoint });
  expect(saved().devices).toEqual([]);
});

test('a device that cannot be reached is refused when it is added, after a second try', async () => {
  const { post, service, phone, file } = await withPhone('chat');
  // Google does this for a moment to some devices that just signed up.
  const slow = service.phone();
  slow.status = 410;
  const adding = post('/api/push', slow.subscription);
  await settle();
  slow.status = 201;
  expect((await adding).status).toBe(200);
  expect(slow.notes.length).toBe(1);
  await post('/api/push/delete', { endpoint: slow.subscription.endpoint });
  const dead = service.phone();
  dead.status = 403;
  const { status, body } = await post('/api/push', dead.subscription);
  expect({ status, error: body.error }).toEqual({ status: 502, error: expect.stringContaining('403') });
  for (const bad of [null, {}, { ...phone.subscription, endpoint: 'http://127.0.0.1:1/' }, { endpoint: 'https://x.y' }])
    expect((await post('/api/push', bad)).status).toBe(400);
  expect(JSON.parse(readFileSync(file, 'utf8')).devices).toEqual([phone.subscription]);
  // Paired machines only get to the chats.
  expect(allowed('/api/push', 'GET') || allowed('/api/push', 'POST') || allowed('/api/push/delete', 'POST')).toBe(
    false,
  );
});
