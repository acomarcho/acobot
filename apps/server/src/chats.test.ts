import { type Chat, type FileRef, type Item, type ServerEvent } from '@acobot/shared';
import { eq } from 'drizzle-orm';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import { WebSocket } from 'ws';
import { DEFAULT_BOT, loadItems, openDb, saveItem } from './db.ts';
import { DECLINED, rulesOf } from './runner.ts';
import { chats } from './schema.ts';
import { SHOWN_MAX_BYTES } from './shown.ts';
import { MODEL, fakeOpencode, closers, boot, browser, until, kinds } from './fixtures/harness.ts';

test('a new chat starts a session with the bot prompt and streams the answer to an open browser', async () => {
  const fake = fakeOpencode('chat');
  const { base, post, home } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect(chat.botId).toBe(DEFAULT_BOT.id);
  expect(fake.calls.create[0]).toEqual({
    location: { directory: home },
    model: { providerID: 'opencode-go', id: 'kimi-k3.1-pro' },
    permissions: rulesOf('ask', '.acobot/bots/acobot/MEMORY.md'),
  });
  expect(fake.calls.instructions[0]).toMatchObject({ sessionID: fake.sessionId(), key: 'acobot.bot' });
  expect(fake.calls.instructions[0].value.startsWith(DEFAULT_BOT.prompt)).toBe(true);
  expect(fake.calls.prompt[0]).toMatchObject({ sessionID: fake.sessionId(), text: 'say hi', files: [] });
  expect(chat.title).toBe('say hi');
  expect(kinds(b.items)).toEqual(['message', 'message']);
  // It was on screen the whole time, so nothing is unread.
  expect(b.chats.get(chat.id)?.unread).toBe(false);
});

test('a preview leaves unread and subscriptions alone and a cached open still streams the next turn', async () => {
  const { base, db, post } = await boot(fakeOpencode('chat').oc);
  for (const id of ['a', 'b']) {
    db.insert(chats)
      .values({
        id,
        sessionId: id,
        botId: DEFAULT_BOT.id,
        title: id,
        status: 'idle',
        access: 'ask',
        unread: true,
        createdAt: 0,
        updatedAt: 0,
      })
      .run();
    saveItem(db, id, { id: 'initial', kind: 'message', by: 'user', at: 1, text: 'hello' });
  }
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws');
  closers.push(() => ws.close());
  const received: ServerEvent[] = [];
  ws.on('message', (raw) => received.push(JSON.parse(String(raw))));
  await until(() => received.some((e) => e.type === 'hello'));
  const open = (chatId: string, options = {}) => ws.send(JSON.stringify({ type: 'open', chatId, ...options }));
  const pages = () => received.filter((e) => e.type === 'items');
  const unread = (id: string) => db.select().from(chats).where(eq(chats.id, id)).get()!.unread;
  open('a');
  open('b', { preview: true });
  await until(() => pages().length === 2);
  expect(unread('a')).toBe(false);
  expect(unread('b')).toBe(true);
  const preview = pages()[1];
  expect(preview).toMatchObject({ chatId: 'b', preview: true, version: expect.any(Number) });
  const send = async (id: string) => {
    await post('/api/chats/' + id + '/messages', { text: 'more', files: [] });
    await until(() =>
      received.some((e) => e.type === 'item' && e.chatId === id && e.item.kind === 'message' && e.item.text === 'more'),
    );
  };
  await send('a');
  open('b', { known: preview.version });
  await until(() => !unread('b'));
  await send('b');
  expect(pages()).toHaveLength(2);
});

test('a large live tool result stays on the server until the card opens', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  const data = { sessionID: fake.sessionId(), id: 'large-tool', name: 'shell' };
  const output = 'line of output\n'.repeat(1000);
  fake.emit({ type: 'session.tool.input.started', data });
  fake.emit({ type: 'session.tool.success', data: { ...data, content: [{ type: 'text', text: output }] } });
  await until(() => (b.items.get(data.id) as { state?: string })?.state === 'done');
  expect(b.items.get(data.id)).toMatchObject({ output: '', hasOutput: true });
  const res = await fetch(base + '/api/chats/' + chat.id + '/tools/' + data.id);
  expect(await res.json()).toEqual({ output, children: [] });
});

test('after each call the chat says how full its context window is, and the number stays for a browser that comes later', async () => {
  const { base, post } = await boot(fakeOpencode('chat').oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  // Nothing has been answered in this chat yet.
  expect(chat.contextUsed).toBe(null);
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  // What the recorded call read (input 12182 + cache.read 2688) plus what it wrote (output 8).
  expect(b.chats.get(chat.id)?.contextUsed).toBe(14878);
  // A browser that opens later gets it with the chat list, from the stored chat and not from the stream.
  const later = await browser(base);
  expect(later.chats.get(chat.id)?.contextUsed).toBe(14878);
});

test('a chat nobody is looking at turns unread when it finishes, and opening it clears that', async () => {
  const { base, post } = await boot(fakeOpencode('tool-full').oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'list files', files: [], access: 'full', model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect(b.chats.get(chat.id)?.unread).toBe(true);
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.unread === false);
});

test('a chat that ended on an error says so in the list until the next message', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'full', model: MODEL });
  const list = () => b.chats.get(chat.id);
  await until(() => list()?.status === 'idle');
  expect(list()).toMatchObject({ unread: true, failed: false });
  const sessionID = fake.sessionId();
  fake.emit({ type: 'session.execution.started', data: { sessionID } } as any);
  await until(() => list()?.status === 'working');
  fake.emit({
    type: 'session.execution.failed',
    data: { sessionID, error: { type: 'api', message: 'Out of credits' } },
  } as any);
  await until(() => list()?.status === 'idle');
  expect(list()).toMatchObject({ unread: true, failed: true, preview: 'Out of credits' });
  // A browser that opens later hears it too.
  expect((await browser(base)).chats.get(chat.id)?.failed).toBe(true);
  await post(`/api/chats/${chat.id}/messages`, { text: 'try again', files: [] });
  await until(() => list()?.failed === false);
  expect(list()?.preview).not.toBe('Out of credits');
});

test('a chat says when its status last changed, so the list can show how long it has been working', async () => {
  const { base, post } = await boot(fakeOpencode('ask-allow').oc);
  const b = await browser(base);
  const before = Date.now();
  const { body: chat } = await post('/api/chats', { text: 'make a note', files: [], access: 'ask', model: MODEL });
  expect(chat.status).toBe('working');
  expect(chat.statusAt).toBeGreaterThanOrEqual(before);
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'needs');
  const asked = b.chats.get(chat.id)!.statusAt;
  expect(asked).toBeGreaterThanOrEqual(chat.statusAt);
  const card = [...b.items.values()].find((i) => i.kind === 'tool') as Extract<Item, { kind: 'tool' }>;
  await new Promise((r) => setTimeout(r, 5));
  await post(`/api/chats/${chat.id}/asks/${card.ask!.requestId}`, { decision: 'once' });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect(b.chats.get(chat.id)!.statusAt).toBeGreaterThan(asked);
});

test('in ask mode a command waits for an approval card, and Allow once lets it run', async () => {
  const fake = fakeOpencode('ask-allow');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'make a note', files: [], access: 'ask', model: MODEL });
  await b.open(chat.id);
  await until(
    () => b.chats.get(chat.id)?.status === 'needs' && [...b.items.values()].some((i) => i.kind === 'tool' && i.ask),
  );
  const card = [...b.items.values()].find((i) => i.kind === 'tool') as Extract<Item, { kind: 'tool' }>;
  expect(card.ask?.state).toBe('pending');
  await post(`/api/chats/${chat.id}/asks/${card.ask!.requestId}`, { decision: 'once' });
  expect(fake.calls.reply[0]).toEqual({
    sessionID: fake.sessionId(),
    requestID: card.ask!.requestId,
    decision: 'once',
  });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect((b.items.get(card.id) as typeof card).ask?.state).toBe('once');
});

test('Deny sends a reason along, so the bot keeps the turn and explains', async () => {
  const fake = fakeOpencode('ask-deny');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'delete note', files: [], access: 'ask', model: MODEL });
  await b.open(chat.id);
  await until(
    () => b.chats.get(chat.id)?.status === 'needs' && [...b.items.values()].some((i) => i.kind === 'tool' && i.ask),
  );
  const card = [...b.items.values()].find((i) => i.kind === 'tool') as Extract<Item, { kind: 'tool' }>;
  await post(`/api/chats/${chat.id}/asks/${card.ask!.requestId}`, { decision: 'reject' });
  expect(fake.calls.reply[0]).toMatchObject({ decision: 'reject', message: DECLINED });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect(kinds(b.items).at(-1)).toBe('message');
});

test('a question form is answered from the browser', async () => {
  const fake = fakeOpencode('question');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'ask me', files: [], access: 'full', model: MODEL });
  await b.open(chat.id);
  await until(() => [...b.items.values()].some((i) => i.kind === 'form'));
  const form = [...b.items.values()].find((i) => i.kind === 'form') as Extract<Item, { kind: 'form' }>;
  await post(`/api/chats/${chat.id}/forms/${form.formId}`, { answer: { q0: 'Coffee' } });
  expect(fake.calls.formReply[0]).toEqual({
    sessionID: fake.sessionId(),
    formID: form.formId,
    answer: { q0: 'Coffee' },
  });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect((b.items.get(form.id) as typeof form).state).toBe('answered');
});

test('an uploaded file is saved on disk and handed to OpenCode by path', async () => {
  const fake = fakeOpencode('file');
  const { base, post, uploads } = await boot(fake.oc);
  const res = await fetch(base + '/api/files', {
    method: 'POST',
    body: 'The secret word is pineapple.\n',
    headers: { 'x-file-name': encodeURIComponent('../my notes.txt') },
  });
  const file = (await res.json()) as FileRef;
  // The name cannot point outside the upload folder.
  expect(file.name).toBe('_my notes.txt');
  const path = join(uploads, file.id, file.name);
  expect(readFileSync(path, 'utf8')).toBe('The secret word is pineapple.\n');
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', {
    text: 'what does it say?',
    files: [file.id],
    access: 'full',
    model: MODEL,
  });
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'idle' && b.items.size > 1);
  expect(fake.calls.prompt[0].files).toEqual([
    { uri: `file://${path}`, name: file.name, description: `Uploaded by the user, saved at ${path}` },
  ]);
  const sent = [...b.items.values()].find((i) => i.kind === 'message' && i.by === 'user') as Extract<
    Item,
    { kind: 'message' }
  >;
  expect(sent.files).toEqual([file]);
  // The file can be downloaded again, and only real uploads can.
  expect(await (await fetch(`${base}/api/files/${file.id}`)).text()).toBe('The secret word is pineapple.\n');
  expect((await fetch(`${base}/api/files/..%2F..%2Fetc`)).status).toBe(404);
  // A message naming a file that was never uploaded is refused.
  expect((await post('/api/chats', { text: 'x', files: ['nope'], access: 'full', model: MODEL })).status).toBe(400);
});

test('a reply can show images and pages from anywhere, but not uploads or other kinds', async () => {
  const fake = fakeOpencode('chat');
  const { base, home, uploads } = await boot(fake.oc);
  const shown = (path: unknown) => fetch(`${base}/api/shown?path=${encodeURIComponent(String(path))}`);
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  mkdirSync(join(home, 'out'), { recursive: true });
  writeFileSync(join(home, 'out', 'chart.png'), PNG);
  writeFileSync(join(home, 'out', 'page.html'), '<script>document.cookie</script>');
  writeFileSync(join(home, 'out', 'legacy.htm'), '<p>old page</p>');
  writeFileSync(join(home, 'out', 'notes.txt'), 'not shown');
  // A link named like an image, to a file that is not one, and one with no kind in its name.
  symlinkSync(join(home, 'out', 'notes.txt'), join(home, 'out', 'sneaky.png'));
  symlinkSync(join(home, 'out', 'page.html'), join(home, 'out', 'latest'));
  // An image someone uploaded from the message box.
  const res = await fetch(base + '/api/files', {
    method: 'POST',
    body: 'private',
    headers: { 'x-file-name': encodeURIComponent('secret.png') },
  });
  const uploaded = (await res.json()) as FileRef;
  const uploadedPath = join(uploads, uploaded.id, uploaded.name);
  // A file outside the home folder, and one over the size cap.
  const outside = mkdtempSync(join(home, '..', 'outside-'));
  closers.push(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'elsewhere.png'), PNG);
  writeFileSync(join(home, 'out', 'huge.png'), Buffer.alloc(SHOWN_MAX_BYTES + 1));

  const png = await shown('out/chart.png');
  expect(png.status).toBe(200);
  expect(png.headers.get('content-type')).toBe('image/png');
  expect(png.headers.get('x-content-type-options')).toBe('nosniff');
  expect(png.headers.get('content-security-policy')).toMatch(/^default-src 'none'/);
  expect(Buffer.from(await png.arrayBuffer())).toEqual(PNG);
  // The same file by its full path, from outside the home folder, and through a link.
  expect((await shown(join(home, 'out', 'chart.png'))).status).toBe(200);
  expect((await shown(join(outside, 'elsewhere.png'))).status).toBe(200);
  symlinkSync(join(outside, 'elsewhere.png'), join(home, 'out', 'link.png'));
  expect((await shown('out/link.png')).status).toBe(200);
  // The same image kind under its other name.
  writeFileSync(join(home, 'out', 'photo.jpg'), PNG);
  symlinkSync(join(home, 'out', 'photo.jpg'), join(home, 'out', 'alias.jpeg'));
  expect((await shown('out/alias.jpeg')).status).toBe(200);

  // A page runs scripts, but in a sandbox with its own origin, so it never gets the app or its data.
  const page = await shown('out/page.html');
  expect(page.headers.get('content-type')).toMatch(/^text\/html/);
  expect(page.headers.get('content-security-policy')).toMatch(/^sandbox allow-scripts allow-popups/);
  expect(page.headers.get('content-security-policy')).not.toMatch(/same-origin/);
  expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
  expect(page.headers.get('content-security-policy')).toContain("script-src 'unsafe-inline'");
  expect(page.headers.get('content-security-policy')).toContain("connect-src 'none'");
  expect(page.headers.get('content-security-policy')).toContain("form-action 'none'");
  expect(await page.text()).toBe('<script>document.cookie</script>');
  expect((await shown('out/legacy.htm')).headers.get('content-type')).toMatch(/^text\/html/);

  for (const path of [
    'out/notes.txt',
    'out/sneaky.png',
    'out/latest',
    uploadedPath,
    'out/huge.png',
    'out',
    'out/gone.png',
    '',
  ])
    expect((await shown(path)).status, path).toBe(404);
});

test('switching to full access changes the session rules', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'hi', files: [], access: 'ask', model: MODEL });
  const res = await post(`/api/chats/${chat.id}/access`, { access: 'full' });
  expect(res.body.access).toBe('full');
  expect(fake.calls.update[0]).toEqual({
    sessionID: fake.sessionId(),
    permissions: rulesOf('full', '.acobot/bots/acobot/MEMORY.md'),
  });
  await until(() => b.chats.get(chat.id)?.access === 'full');
  expect((await post(`/api/chats/${chat.id}/access`, { access: 'root' })).status).toBe(400);
});

test('Stop interrupts the session and the chat says it stopped', async () => {
  const fake = fakeOpencode('interrupt');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'sleep', files: [], access: 'full', model: MODEL });
  await b.open(chat.id);
  await until(() => [...b.items.values()].some((i) => i.kind === 'tool'));
  await post(`/api/chats/${chat.id}/stop`, {});
  expect(fake.calls.interrupt[0]).toEqual({ sessionID: fake.sessionId() });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect(kinds(b.items).at(-1)).toBe('notice');
  // The stopped call had read the chat before it was cut, so the bar knows that much.
  expect(b.chats.get(chat.id)?.contextUsed).toBe(14972);
});

test('deleting a chat removes it for good: from every browser, the database and OpenCode', async () => {
  const fake = fakeOpencode('chat');
  const { base, post, db } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect((await post(`/api/chats/${chat.id}/delete`, {})).status).toBe(200);
  expect(fake.calls.remove[0]).toEqual({ sessionID: fake.sessionId() });
  await until(() => !b.chats.has(chat.id));
  expect(db.select().from(chats).all()).toEqual([]);
  expect(loadItems(db, chat.id)).toEqual([]);
  // A browser that connects later does not see it either, and it cannot be deleted twice.
  expect((await browser(base)).chats.size).toBe(0);
  expect((await post(`/api/chats/${chat.id}/delete`, {})).status).toBe(404);
});

test('a chat is still deleted when OpenCode cannot remove its session', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  fake.removeFails(new Error('Session not found'));
  expect((await post(`/api/chats/${chat.id}/delete`, {})).status).toBe(200);
  await until(() => !b.chats.has(chat.id));
});

test('a message still waiting on OpenCode when its chat is deleted does not take the server down', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  let fail: ((err: Error) => void) | undefined;
  (fake.oc.client.session as any).compact = () => new Promise((_, reject) => (fail = reject));
  await post(`/api/chats/${chat.id}/messages`, { text: '/compact', files: [] });
  await until(() => fail);
  await post(`/api/chats/${chat.id}/delete`, {});
  fail!(new Error('Session not found'));
  await until(() => !b.chats.has(chat.id));
  expect((await fetch(base + '/api/health')).status).toBe(200);
});

test('after a restart, a chat whose session is gone is settled and its waiting card expires', async () => {
  const db = openDb(':memory:');
  const first = fakeOpencode('ask-allow');
  const one = await boot(first.oc, db);
  const b = await browser(one.base);
  const { body: chat } = await one.post('/api/chats', { text: 'make a note', files: [], access: 'ask', model: MODEL });
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'needs');
  one.server.close();
  // A new server on the same database, with an OpenCode that has no running sessions.
  const two = await boot(fakeOpencode('chat').oc, db);
  const c = await browser(two.base);
  await c.open(chat.id);
  await until(() => c.chats.get(chat.id)?.status === 'idle');
  await until(() => {
    const card = [...c.items.values()].find((i) => i.kind === 'tool');
    return card?.kind === 'tool' && card.ask?.state === 'expired';
  });
  expect(db.select().from(chats).get()?.status).toBe('idle');
});

test('a chat you left turns unread when it finishes', async () => {
  const fake = fakeOpencode('ask-allow');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'make a note', files: [], access: 'ask', model: MODEL });
  await b.open(chat.id);
  await until(() => [...b.items.values()].some((i) => i.kind === 'tool' && i.ask));
  const card = [...b.items.values()].find((i) => i.kind === 'tool') as Extract<Item, { kind: 'tool' }>;
  b.close();
  await new Promise((r) => setTimeout(r, 50));
  await post(`/api/chats/${chat.id}/asks/${card.ask!.requestId}`, { decision: 'once' });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect(b.chats.get(chat.id)?.unread).toBe(true);
});

test('a subagent asking for approval shows a card in its chat, and the answer goes to the subagent', async () => {
  const fake = fakeOpencode('ask-subagent');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'delegate it', files: [], access: 'ask', model: MODEL });
  await b.open(chat.id);
  const pending = () =>
    [...b.items.values()].find((i) => i.kind === 'tool' && i.ask?.state === 'pending') as
      | Extract<Item, { kind: 'tool' }>
      | undefined;
  // In the recording the subagent asks twice, then the main session asks once.
  const askedBy: string[] = [];
  for (let answered = 0; answered < 3; answered++) {
    await until(() => pending() && b.chats.get(chat.id)?.status === 'needs');
    // The card asks are the subagent's until the last one. Its first call has finished by the second ask, while the
    // chat's own session has not finished one yet, so the subagent's usage must not have filled the bar.
    if (answered === 1) expect(b.chats.get(chat.id)?.contextUsed).toBe(null);
    const card = pending()!;
    askedBy.push(card.ask!.sessionId);
    await post(`/api/chats/${chat.id}/asks/${card.ask!.requestId}`, { decision: 'once' });
    expect(fake.calls.reply.at(-1).sessionID).toBe(card.ask!.sessionId);
    await until(
      () => b.items.get(card.id)?.kind === 'tool' && (b.items.get(card.id) as typeof card).ask?.state === 'once',
    );
  }
  expect(askedBy[0]).not.toBe(fake.sessionId());
  expect(askedBy[2]).toBe(fake.sessionId());
  // A subagent searching past chats does not find the chat it works for.
  expect(await fake.useTool('search_chats', { query: 'delegate' }, askedBy[0])).toEqual([]);
  expect((await fake.useTool('search_chats', { query: 'delegate' }))[0].chat).toBe(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  // The subagent ran calls of its own, but the bar follows the chat's own session: its last call took 15256.
  expect(b.chats.get(chat.id)?.contextUsed).toBe(15256);
  // The commands ran, the subagent's too, and only the ones that asked are in the chat.
  const cards = [...b.items.values()].filter((i) => i.kind === 'tool' && i.ask) as Extract<Item, { kind: 'tool' }>[];
  expect(cards.map((c) => c.state)).toEqual(['done', 'done', 'done']);
  // The subagent's own commands sit under the card that started it, not in the chat's own flow.
  const subagent = [...b.items.values()].find((i) => i.kind === 'tool' && i.name === 'subagent') as Extract<
    Item,
    { kind: 'tool' }
  >;
  const nested = [...b.items.values()].filter((i) => i.parent === subagent.id) as Extract<Item, { kind: 'tool' }>[];
  expect(nested.map((i) => `${i.name}:${i.state}`)).toEqual(['shell:done', 'shell:done']);
  // The report is the subagent's own words, without the tag that names its session.
  expect(subagent.output).toContain('Task complete.');
  expect(subagent.output).not.toContain('<subagent');
  // An answer for something nothing waits for is refused.
  expect((await post(`/api/chats/${chat.id}/asks/per_nope`, { decision: 'once' })).status).toBe(404);
});

test('a new chat gets a title written by its own model from its first message', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  // The first line stands in until the title is written. Quotes and extra lines from the model are dropped.
  expect(chat.title).toBe('say hi');
  await until(() => b.chats.get(chat.id)?.title === 'Saying Hi');
  expect(fake.calls.generate).toHaveLength(1);
  expect(fake.calls.generate[0].model).toEqual({ providerID: 'opencode-go', id: 'kimi-k3.1-pro' });
  expect(fake.calls.generate[0].prompt).toContain('User: say hi');
});

test('a title still gets written when OpenCode has unloaded its models', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  // What OpenCode answers until the models are back, which this first call starts.
  fake.titleReply(Object.assign(new Error(`Model not found: ${MODEL}`), { _tag: 'ModelNotFoundError' }));
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  await until(() => fake.calls.generate?.length === 1);
  fake.titleReply('# "Saying Hi"');
  await until(() => b.chats.get(chat.id)?.title === 'Saying Hi');
  expect(fake.calls.generate).toHaveLength(2);
});

test('renaming a chat updates other clients and wins over a late generated title', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  const before = b.chats.get(chat.id)!;
  const path = `/api/chats/${chat.id}/rename`;
  for (const title of ['  ', 'two\nlines', 'a'.repeat(71), 42]) expect((await post(path, { title })).status).toBe(400);
  expect((await post('/api/chats/missing/rename', { title: 'Test' })).status).toBe(404);
  let finish!: (title: string) => void;
  fake.titleReply(new Promise<string>((resolve) => (finish = resolve)));
  const generation = post(`/api/chats/${chat.id}/title`, {});
  await until(() => fake.calls.generate.length === 2);
  const title = 'Build #42 — Ready.';
  expect((await post(path, { title: `  ${title} ` })).body).toEqual({ ...before, title });
  finish('Late suggestion');
  expect((await generation).body.title).toBe(title);
  await until(() => b.chats.get(chat.id)?.title === title);
  const reopened = await browser(base);
  await until(() => reopened.chats.get(chat.id)?.title === title);
  expect(fake.calls.generate).toHaveLength(2);
});

test('OpenCode can rename this chat or another accessible chat without sending a message', async () => {
  const fake = fakeOpencode('chat');
  const { post, server } = await boot(fake.oc);
  const create = (access: Chat['access']) => post('/api/chats', { text: 'say hi', files: [], access, model: MODEL });
  const { body: a } = await create('ask');
  const first = fake.sessionId();
  const { body: b } = await create('full');
  const second = fake.sessionId();
  const rename = (session: string, title: string, chat?: string) =>
    fake.useTool('rename_chat', { title, chat }, session);
  expect(await rename(first, 'My chat')).toEqual({ chat: a.id, title: 'My chat' });
  await expect(rename(first, 'Blocked', b.id)).rejects.toThrow(/full access/i);
  await expect(rename(first, ' ')).rejects.toThrow(/title/i);
  await expect(rename('unknown', 'Blocked')).rejects.toThrow(/chat/i);
  await rename(second, 'Build logs', a.id);
  expect(server.runner.chat(a.id)?.title).toBe('Build logs');
  expect(fake.calls.prompt).toHaveLength(2);
});

test('OpenCode can delete another accessible chat, even a busy one, but not its own', async () => {
  const fake = fakeOpencode('ask-allow');
  const { base, post, server, db } = await boot(fake.oc);
  const b = await browser(base);
  const create = (access: Chat['access']) =>
    post('/api/chats', { text: 'make a note', files: [], access, model: MODEL });
  // Only the first chat plays the recording, so it is the one left waiting on an approval.
  const { body: busy } = await create('ask');
  await until(() => b.chats.get(busy.id)?.status === 'needs');
  const { body: a } = await create('ask');
  const first = fake.sessionId();
  const { body: full } = await create('full');
  const remove = (session: string, chat?: string) => fake.useTool('delete_chat', { chat }, session);
  await expect(remove(first, full.id)).rejects.toThrow(/full access/i);
  await expect(remove(first, a.id)).rejects.toThrow(/cannot delete itself/);
  await expect(remove(first, 'gone')).rejects.toThrow(/not found/i);
  expect(await remove(first, busy.id)).toEqual({ chat: busy.id, deleted: true });
  await until(() => !b.chats.has(busy.id));
  expect(server.runner.chat(busy.id)).toBeUndefined();
  expect(loadItems(db, busy.id)).toEqual([]);
  expect(server.runner.chat(full.id)).toBeDefined();
});

test('Regenerate title uses the first 5 messages and intervening tool calls without output', async () => {
  const fake = fakeOpencode('chat');
  const { base, post, db } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle' && b.chats.get(chat.id)?.title === 'Saying Hi');
  // The recording holds 2 messages. Only tools before the fifth belong in the prompt.
  let at = loadItems(db, chat.id).at(-1)!.at;
  saveItem(db, chat.id, { id: 'n', at: ++at, kind: 'notice', text: 'Switched to GLM-5.3' });
  const tool = { kind: 'tool', name: 'shell', state: 'done', output: 'private results' } as const;
  saveItem(db, chat.id, { ...tool, id: 'early', at: ++at, detail: 'git status' });
  for (let i = 3; i <= 6; i++)
    saveItem(db, chat.id, {
      id: `m${i}`,
      at: ++at,
      kind: 'message',
      by: i % 2 ? 'user' : 'bot',
      text: `msg ${i}`,
    });
  saveItem(db, chat.id, { ...tool, id: 'late', at: ++at, detail: 'git push' });
  fake.titleReply('Counting Messages');
  const res = await post(`/api/chats/${chat.id}/title`, {});
  expect(res.body.title).toBe('Counting Messages');
  await until(() => b.chats.get(chat.id)?.title === 'Counting Messages');
  const prompt: string = fake.calls.generate.at(-1).prompt;
  expect(prompt.match(/^(User|Assistant): /gm)).toHaveLength(5);
  expect(prompt).toContain('Tool: shell git status\n\nUser: msg 3');
  expect(prompt).not.toContain('private results');
  expect(prompt).not.toContain('git push');
  expect(prompt).toContain('User: msg 5');
  expect(prompt).not.toContain('msg 6');
  expect(prompt).not.toContain('Switched');
  expect((await post('/api/chats/nope/title', {})).status).toBe(404);
  // A chat from before models could be picked has none, so OpenCode's default writes its title.
  db.update(chats).set({ model: '' }).where(eq(chats.id, chat.id)).run();
  await post(`/api/chats/${chat.id}/title`, {});
  expect(fake.calls.generate.at(-1).model).toBeUndefined();
});

test('when no title can be written the chat keeps its first line', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  fake.titleReply(new Error('Out of credits'));
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], access: 'ask', model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle' && fake.calls.generate?.length === 1);
  expect(b.chats.get(chat.id)?.title).toBe('say hi');
  const res = await post(`/api/chats/${chat.id}/title`, {});
  expect(res).toEqual({ status: 502, body: { error: 'Out of credits' } });
  // A blank answer changes nothing either.
  fake.titleReply('  \n');
  expect((await post(`/api/chats/${chat.id}/title`, {})).body.title).toBe('say hi');
});

test('pinning survives reconnect and leaves chat activity alone', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  const before = b.chats.get(chat.id)!;
  expect(before.pinnedAt).toBeNull();
  const path = `/api/chats/${chat.id}/pin`;
  expect((await post(path, { pinned: 'yes' })).status).toBe(400);
  expect((await post('/api/chats/missing/pin', { pinned: true })).status).toBe(404);
  await post(path, { pinned: true });
  await until(() => b.chats.get(chat.id)?.pinnedAt);
  const other = await browser(base);
  await until(() => other.chats.has(chat.id));
  expect(other.chats.get(chat.id)).toEqual({ ...before, pinnedAt: expect.any(Number) });
  await post(path, { pinned: false });
  await until(() => other.chats.get(chat.id)?.pinnedAt === null);
});
