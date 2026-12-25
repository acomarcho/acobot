import { AUTOMATIONS_PATH, PING, PONG, type Item } from '@acobot/shared';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vite-plus/test';
import { WebSocket, WebSocketServer } from 'ws';
import { DEFAULT_BOT, loadItems } from './db.ts';
import { dropSilent } from './server.ts';
import { allowed } from './machines.ts';
import { openPush } from './push.ts';
import { recording } from './fixtures/recording.ts';
import { pushService } from './fixtures/push-service.ts';
import { MODEL, fakeOpencode, closers, boot, until } from './fixtures/harness.ts';

// A server with one phone that gets its notifications, past the note that says they are on.
async function withPhone(recording: string) {
  const fake = fakeOpencode(recording);
  const s = await boot(fake.oc);
  const service = await pushService(s.home);
  closers.push(service.close);
  const phone = service.phone();
  expect((await s.post('/api/push', phone.subscription)).status).toBe(200);
  expect(phone.notes.splice(0)).toMatchObject([{ title: 'Notifications are on' }]);
  return { ...s, fake, service, phone, file: join(s.home, '.acobot', 'push.json') };
}
// Long enough for a note that should not come to have come.
const settle = () => new Promise((r) => setTimeout(r, 150));

test('a finished chat reaches the phone, and turns with work still running make one sound until it is touched', async () => {
  const { post, server, fake, phone } = await withPhone('chat');
  const { body: chat } = await post('/api/chats', { text: 'say hi', access: 'ask', model: MODEL });
  await until(() => phone.notes.length === 1);
  const { preview } = server.runner.chat(chat.id)!;
  expect(preview).not.toBe('say hi');
  expect(phone.notes[0]).toEqual({ title: expect.any(String), body: preview, path: `/?c=${chat.id}`, alert: true });
  expect(phone.headers.at(-1)).toMatchObject({ ttl: '86400', urgency: 'high' });
  // Google holds notes with one back after 20 in a row.
  expect(phone.headers.at(-1)).not.toHaveProperty('topic');
  // What a turn OpenCode starts by itself looks like, as when a background task reports back.
  const turn = (end: object) => {
    for (const event of [{ type: 'session.execution.started', data: {} }, end] as any[])
      fake.emit({ ...event, data: { ...event.data, sessionID: fake.sessionId() } });
  };
  const done = { type: 'session.execution.succeeded' };
  turn(done);
  await until(() => phone.notes.length === 2);
  expect(phone.notes[1].alert).toBe(true);
  // With a task still running, as in a loop, more turns stay quiet until someone was there.
  const { info } = recording('background').find((e) => e.type === 'experimental.job.updated').data;
  const job = { ...info, sessionID: fake.sessionId() };
  fake.emit({ type: 'experimental.job.updated', data: { info: job } } as any);
  await until(() => server.runner.chat(chat.id)?.status === 'background');
  turn(done);
  await until(() => phone.notes.length === 3);
  expect(phone.notes[2].alert).toBe(false);
  server.runner.touched(chat.id, 90_000);
  turn(done);
  await until(() => phone.notes.length === 4);
  expect(phone.notes[3].alert).toBe(true);
  // The task needs a yes. Going on once it has one is no news, so the last reply does not come again.
  const asked = recording('ask-allow').find((e) => e.type === 'permission.asked').data;
  const { source: _, ...ask } = { ...asked, sessionID: info.childSessionID };
  fake.emit({ type: 'permission.asked', data: ask } as any);
  await until(() => phone.notes.length === 5);
  expect(phone.notes[4].body).toBe('Needs approval: echo hello > note.txt');
  fake.emit({
    type: 'permission.replied',
    data: { sessionID: ask.sessionID, requestID: ask.id, reply: 'once' },
  } as any);
  await until(() => server.runner.chat(chat.id)?.status === 'background');
  await settle();
  expect(phone.notes.length).toBe(5);
  turn({ type: 'session.execution.failed', data: { error: { type: 'api', message: 'Out of credits' } } });
  await until(() => phone.notes.length === 6);
  expect(phone.notes[5]).toMatchObject({ body: expect.stringMatching(/^Failed: .*Out of credits/), alert: true });
});

test('an approval and a question reach the phone with what is asked', async () => {
  const ask = await withPhone('ask-allow');
  const { body: chat } = await ask.post('/api/chats', { text: 'make a note', access: 'ask', model: MODEL });
  await until(() => ask.phone.notes.length === 1);
  expect(ask.phone.notes[0]).toMatchObject({
    body: expect.stringMatching(/^Needs approval: ./),
    path: `/?c=${chat.id}`,
  });
  const card = loadItems(ask.db, chat.id).find((i) => i.kind === 'tool') as Extract<Item, { kind: 'tool' }>;
  await ask.post(`/api/chats/${chat.id}/asks/${card.ask!.requestId}`, { decision: 'once' });
  await until(() => ask.phone.notes.length === 2);
  expect(ask.phone.notes[1].body).toBe(ask.server.runner.chat(chat.id)!.preview);

  const question = await withPhone('question');
  const { body: other } = await question.post('/api/chats', { text: 'ask me', access: 'full', model: MODEL });
  await until(() => question.phone.notes.length === 1);
  const form = loadItems(question.db, other.id).find((i) => i.kind === 'form') as Extract<Item, { kind: 'form' }>;
  expect(question.phone.notes[0].body).toBe(form.fields[0].description || form.fields[0].title);
});

test('a page can ask for a sign of life, and one that gives none is let go', async () => {
  const { base } = await boot(fakeOpencode('chat').oc);
  const page = new WebSocket(base.replace('http', 'ws') + '/ws?ping=1');
  closers.push(() => page.close());
  const heard: string[] = [];
  page.on('message', (data) => heard.push(String(data)));
  await until(() => heard.length === 2);
  expect(heard[0]).toBe(PONG);
  page.send(PING);
  await until(() => heard.length === 3);
  expect(heard[2]).toBe(PONG);

  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => server.once('listening', resolve));
  const pulse = dropSilent(server, 50);
  closers.push(() => (clearInterval(pulse), server.close()));
  const { port } = server.address() as { port: number };
  const connect = (autoPong: boolean) => new WebSocket(`ws://127.0.0.1:${port}`, { autoPong });
  const [here, gone] = [connect(true), connect(false)];
  closers.push(() => here.close());
  await new Promise((resolve) => gone.once('close', resolve));
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(here.readyState).toBe(WebSocket.OPEN);
  expect(server.clients.size).toBe(1);
});

test('a chat someone is at waits until they leave it untouched, and a touch means they saw it', async () => {
  const { base, post, server, fake, phone } = await withPhone('chat');
  const { body: chat } = await post('/api/chats', { text: 'say hi', access: 'ask', model: MODEL });
  await until(() => phone.notes.length === 1);
  const page = async () => {
    const ws = new WebSocket(base.replace('http', 'ws') + '/ws');
    closers.push(() => ws.close());
    await new Promise((resolve) => ws.once('open', resolve));
    ws.send(JSON.stringify({ type: 'open', chatId: chat.id }));
    return (ago: number | null) => ws.send(JSON.stringify({ type: 'touch', ago, chatId: null, preview: true }));
  };
  const touch = await page();
  const finish = async () => {
    for (const type of ['started', 'succeeded'])
      fake.emit({ type: `session.execution.${type}`, data: { sessionID: fake.sessionId() } } as any);
    await until(() => server.runner.chat(chat.id)?.status === 'idle');
  };
  // Open, but nobody ever touched it, as on a computer that went to sleep.
  await finish();
  await until(() => phone.notes.length === 2);

  touch(0);
  await settle();
  await finish();
  await settle();
  expect(phone.notes.length).toBe(2);
  touch(0);
  touch(null);
  await settle();
  expect(phone.notes.length).toBe(2);

  // Touched before the end and then no more: the note comes once the minute is over, here almost at once.
  touch(59_600);
  await settle();
  await finish();
  await settle();
  expect(phone.notes.length).toBe(2);
  await until(() => phone.notes.length === 3);

  // Hiding the page does not wait.
  touch(0);
  await settle();
  await finish();
  touch(null);
  await until(() => phone.notes.length === 4);
});

test('a turn that only started a background task does not say it is done', async () => {
  const { post, server, phone } = await withPhone('background');
  const { body: chat } = await post('/api/chats', { text: 'review', access: 'full', model: MODEL });
  await until(() => server.runner.chat(chat.id)?.status === 'background');
  await settle();
  expect(phone.notes).toEqual([]);
});

test.each([
  ['interrupt', 'working'],
  ['ask-allow', 'needs'],
  ['background', 'background'],
])('an OpenCode restart that cuts off a chat says so once, and not Done: %s while %s', async (name, status) => {
  const { post, server, phone } = await withPhone(name);
  const { body: chat } = await post('/api/chats', { text: 'go', access: 'ask', model: MODEL });
  await until(() => server.runner.chat(chat.id)?.status === status);
  await settle();
  phone.notes.length = 0;
  server.runner.detach();
  server.runner.attach(fakeOpencode('chat').oc);
  await until(() => phone.notes.length > 0);
  await settle();
  expect(phone.notes.map((note) => note.body)).toEqual([expect.stringMatching(/^Failed: OpenCode restarted/)]);
  expect(server.runner.chat(chat.id)).toMatchObject({
    failed: true,
    preview: expect.stringMatching(/^OpenCode restarted/),
  });
});

test('a chat cut off halfway through a reply ends as failed, though the half reply is saved after the error', async () => {
  const { post, server, db, fake } = await withPhone('chat');
  const { body: chat } = await post('/api/chats', { text: 'say hi', access: 'full', model: MODEL });
  const now = () => server.runner.chat(chat.id)!;
  await until(() => now().status === 'idle');
  const emit = (type: string, data = {}) =>
    fake.emit({ type, data: { sessionID: fake.sessionId(), assistantMessageID: 'half', ordinal: 0, ...data } } as any);
  emit('session.execution.started');
  emit('session.text.started');
  emit('session.text.delta', { delta: 'Half a rep' });
  await until(() => now().status === 'working');
  await settle();
  server.runner.detach();
  server.runner.attach(fakeOpencode('chat').oc);
  await until(() => now().status === 'idle');
  expect(loadItems(db, chat.id).some((i) => i.kind === 'message' && i.text === 'Half a rep')).toBe(true);
  expect(now()).toMatchObject({ failed: true, preview: expect.stringMatching(/^OpenCode restarted/) });
});

test('a chat the user stopped does not notify', async () => {
  const { post, server, db, phone } = await withPhone('interrupt');
  const { body: chat } = await post('/api/chats', { text: 'sleep', access: 'full', model: MODEL });
  await until(() => loadItems(db, chat.id).some((i) => i.kind === 'tool'));
  await post(`/api/chats/${chat.id}/stop`, {});
  await until(() => server.runner.chat(chat.id)?.status === 'idle');
  await settle();
  expect(phone.notes).toEqual([]);
  expect(server.runner.chat(chat.id)?.failed).toBe(false);
});

test('a chat another chat started keeps its end to itself, but not a failure', async () => {
  const { post, server, fake, phone } = await withPhone('chat');
  await post('/api/chats', { text: 'coordinate', access: 'ask', model: MODEL });
  await until(() => phone.notes.length === 1);
  const { chat } = await fake.useTool('start_chat', { text: 'explore' }, fake.sessionId());
  const worker = fake.sessionId();
  const emit = (type: string, data = {}) => fake.emit({ type, data: { ...data, sessionID: worker } } as any);
  emit('session.execution.succeeded');
  await until(() => server.runner.chat(chat)?.status === 'idle');
  await settle();
  expect(phone.notes.length).toBe(1);
  emit('session.execution.started');
  emit('session.execution.failed', { error: { type: 'api', message: 'Out of credits' } });
  await until(() => phone.notes.length === 2);
  expect(phone.notes[1]).toMatchObject({ body: expect.stringMatching(/^Failed: /), path: `/?c=${chat}` });
});

test('an automation that finishes notifies through its chat, and one that cannot start says why', async () => {
  const { post, server, phone } = await withPhone('chat');
  const daily = { name: 'Digest', text: 'sum up', cron: '0 8 * * *', on: true };
  await post(AUTOMATIONS_PATH, { ...daily, botId: DEFAULT_BOT.id, model: MODEL, reasoning: '', access: 'full' });
  const due = () => server.automations.tick(server.automations.list()[0].nextAt!);
  await due();
  await until(() => phone.notes.length === 1);
  expect(phone.notes[0].path).toMatch(/^\/\?c=/);
  server.runner.detach();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await due();
  log.mockRestore();
  await until(() => phone.notes.length === 2);
  expect(phone.notes[1]).toEqual({
    title: 'Digest',
    body: 'Did not run: OpenCode is not running right now.',
    path: `/?t=automations&run=${server.automations.list()[0].id}`,
    alert: true,
  });
});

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
