import { expect, test, vi, onTestFinished } from 'vite-plus/test';
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from './server.ts';
import { openDb, loadItems } from './db.ts';
import { pendingItems } from './pages.ts';
import { pushService } from './fixtures/push-service.ts';

// Use the HTTP routes and real child transport. Only replace `codex app-server`.
function boot() {
  const home = mkdtempSync(join(process.env.HOME!, 'acobot-codex-'));
  copyFileSync(new URL('./fixtures/codex.mjs', import.meta.url), join(home, 'codex'));
  chmodSync(join(home, 'codex'), 0o700);
  vi.stubEnv('PATH', home + ':' + process.env.PATH);
  const db = openDb(':memory:');
  const deps = { db, home, uploads: home, artifacts: home, models: home, bots: home, push: join(home, 'push.json') };
  let server = createApp(deps);
  onTestFinished(() => {
    server.runner.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const call = async (path: string, body?: unknown, status = 200) => {
    const response = await server.app.request('http://localhost/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { host: 'localhost' },
      body: JSON.stringify(body),
    });
    const result = (await response.json()) as any;
    expect(response.status, JSON.stringify(result)).toBe(status);
    return result;
  };
  const start = async (text: string) =>
    (await call('chats', { engine: 'codex', text, reasoning: 'ultra', speed: 'priority' })).id;
  const wait = (id: string, status = 'idle') =>
    vi.waitFor(() => expect(server.runner.chat(id)?.status).toBe(status), { timeout: 3000 });
  return {
    home,
    call,
    start,
    wait,
    items: (id: string) => loadItems(db, id),
    pending: (id: string) => pendingItems(db, id),
    chat: (id: string) => server.runner.chat(id),
    restart: () => {
      server.runner.close();
      server = createApp(deps);
    },
  };
}

test('Codex catalog, skill, speed, native thread resume and compact', async () => {
  const s = boot();
  const catalog = await s.call('models?engine=codex');
  expect(catalog.default).toBe('astra');
  expect(catalog.models).toHaveLength(2);
  await s.call('chats', { engine: 'codex', text: 'hi', speed: 'ultrafast' }, 400);
  const id = await s.start('use /kickoff');
  await s.wait(id);
  expect(s.chat(id)).toMatchObject({
    speed: 'priority',
    contextUsed: 37,
    contextWindow: 100000,
    preview: 'astra ultra priority kickoff',
  });
  s.restart();
  await s.call(`chats/${id}/messages`, { text: '/compact' });
  await s.wait(id);
  expect(JSON.stringify(s.items(id))).toMatch(/summarized/i);
  await s.call(`chats/${id}/model`, { model: 'small' });
  expect(s.chat(id)).toMatchObject({ model: 'small', reasoning: '', speed: '' });
  await s.call(`chats/${id}/messages`, { text: 'again' });
  await s.wait(id);
  expect(s.chat(id)?.preview).toContain('resumed');
});

test.each(['delegate', 'v2'])('late child result wakes the original chat once: %s', async (prompt) => {
  const s = boot(),
    id = await s.start(prompt);
  await s.wait(id, 'background');
  await s.wait(id);
  expect(
    s
      .items(id)
      .filter((x) => x.kind === 'message')
      .map((x) => x.text),
  ).toEqual([prompt, 'Working in the background', 'All done']);
  const worker = s.items(id).find((x) => x.kind === 'tool' && x.name === 'subagent');
  expect(worker).toMatchObject({ output: 'Report', state: 'done' });
  expect(s.items(id)).toContainEqual(expect.objectContaining({ name: 'shell', parent: worker?.id, output: 'source' }));
  expect(s.pending(id)).toEqual([]);
});

test('a goal keeps the chat live until paused and reports each change once', async () => {
  const s = boot(),
    id = await s.start('/goal Run checks');
  await s.wait(id, 'background');
  expect(s.chat(id)?.pending).toEqual(['Goal: Run checks']);
  await s.call(`chats/${id}/messages`, { text: '/goal pause' });
  await s.wait(id);
  expect(s.chat(id)?.pending).toBeNull();
  expect(s.items(id).flatMap((i) => (i.kind === 'notice' ? [i.text] : []))).toEqual([
    'Goal active: Run checks',
    'Goal paused: Run checks',
  ]);
});

test('a mode-only chat can restart before its first native turn', async () => {
  const s = boot(),
    id = await s.start('/plan');
  await s.wait(id);
  s.restart();
  await s.call(`chats/${id}/messages`, { text: 'mode' });
  await s.wait(id);
  expect(s.chat(id)).toMatchObject({ plan: true, preview: 'plan fresh' });
});

test('a native turn can be steered between acceptance and the start notification', async () => {
  const s = boot(),
    id = await s.start('slow start');
  await vi.waitFor(() => expect(s.chat(id)?.contextUsed).toBe(1));
  await s.call(`chats/${id}/messages`, { text: 'new instruction' });
  await s.wait(id);
  expect(s.chat(id)?.preview).toBe('steered: new instruction');
});

test('Ask first refuses a resume that falls back to plain read-only without the protected profile', async () => {
  const s = boot(),
    id = await s.start('first');
  await s.wait(id);
  s.restart();
  vi.stubEnv('FIXTURE_IGNORE_PROFILE', '1');
  await s.call(`chats/${id}/messages`, { text: 'again' });
  await s.wait(id);
  expect(s.items(id).at(-1)).toMatchObject({ text: expect.stringContaining('requested access') });
  expect(s.items(id).filter((i) => i.kind === 'message' && i.by === 'bot')).toHaveLength(1);
});

test('legacy MCP approval questions cannot authorize a call without showing its arguments', async () => {
  const s = boot(),
    id = await s.start('legacy approval');
  await s.wait(id);
  expect(s.chat(id)?.preview).toBe('declined');
  expect(s.items(id).some((i) => i.kind === 'form')).toBe(false);
});

test.each([
  ['model', 'small persistent null'],
  ['reasoning', 'astra null priority'],
  ['speed', 'astra ultra null'],
])('a follow-up with changed %s waits for a new native turn', async (setting, expected) => {
  const s = boot(),
    id = await s.start('ask');
  await s.wait(id, 'needs');
  const [tool] = s.pending(id);
  if (tool.kind !== 'tool' || !tool.ask) throw Error('Missing approval');
  if (setting === 'model') {
    await s.call(`chats/${id}/model`, { model: 'small' });
    await s.call(`chats/${id}/reasoning`, { reasoning: 'persistent' });
  } else await s.call(`chats/${id}/reasoning`, { [setting]: '' });
  await s.call(`chats/${id}/messages`, { text: 'new task' });
  await s.call(`chats/${id}/asks/${tool.ask.requestId}`, { decision: 'reject' });
  await s.wait(id);
  expect(s.chat(id)?.preview).toContain(expected);
});

test('a follow-up rejected just before the completion notification is sent once', async () => {
  const s = boot(),
    id = await s.start('slow start');
  await vi.waitFor(() => expect(s.chat(id)?.contextUsed).toBe(1));
  await s.call(`chats/${id}/messages`, { text: 'just in time' });
  await s.wait(id);
  expect(s.items(id).flatMap((i) => (i.kind === 'message' && i.by === 'bot' ? [i.text] : []))).toEqual([
    'Original reply',
    'Follow-up reply',
  ]);
});

test('Ask first overrides auto-approved connector, account, tool and MCP settings on start and resume', async () => {
  const s = boot(),
    id = await s.start('connector policy');
  await s.wait(id);
  expect(s.chat(id)?.preview).toBe('prompt,user,prompt,prompt,prompt');
  s.restart();
  await s.call(`chats/${id}/messages`, { text: 'connector policy' });
  await s.wait(id);
  expect(s.chat(id)?.preview).toBe('prompt,user,prompt,prompt,prompt');
});

test('approval scope, stale requests, wrong chat, one-time answers and Plan questions', async () => {
  const s = boot(),
    id = await s.start('ask');
  await s.wait(id, 'needs');
  const [tool] = s.pending(id);
  if (tool.kind !== 'tool' || !tool.ask) throw Error('Missing approval');
  expect(tool.detail).toContain('network');
  const path = `asks/${tool.ask.requestId}`;
  await s.call(`chats/other/${path}`, { decision: 'once' }, 404);
  await s.call(`chats/${id}/${path}`, { decision: 'always' }, 404);
  await s.call(`chats/${id}/${path}`, { decision: 'reject' });
  await s.wait(id);
  expect(s.chat(id)?.preview).toBe('decline');
  await s.call(`chats/${id}/messages`, { text: 'expire' });
  await s.wait(id);
  expect(s.items(id)).toContainEqual(expect.objectContaining({ ask: expect.objectContaining({ state: 'expired' }) }));
  await s.call(`chats/${id}/messages`, { text: '/plan question' });
  await s.wait(id, 'needs');
  const [form] = s.pending(id);
  if (form.kind !== 'form') throw Error('Missing form');
  await s.call(`chats/${id}/forms/${form.formId}`, { answer: { color: 'Blue' } });
  await s.wait(id);
  expect(s.chat(id)?.preview).toBe('Blue');
  expect(s.pending(id)).toEqual([]);
});

test('Stop revokes pending approvals and rejects new input before accepting it', async () => {
  const s = boot(),
    id = await s.start('ask');
  await s.wait(id, 'needs');
  const [tool] = s.pending(id);
  if (tool.kind !== 'tool' || !tool.ask) throw Error('Missing approval');
  const stopping = s.call(`chats/${id}/stop`, {});
  await vi.waitFor(() => expect(s.pending(id)).toEqual([]), { interval: 5 });
  await s.call(`chats/${id}/asks/${tool.ask.requestId}`, { decision: 'once' }, 404);
  await s.call(`chats/${id}/messages`, { text: 'should not save' }, 502);
  await stopping;
  expect(JSON.stringify(s.items(id))).not.toContain('should not save');
});

test('a task behind /plan waits for the new mode instead of steering the previous turn', async () => {
  const s = boot(),
    id = await s.start('ask');
  await s.wait(id, 'needs');
  const [tool] = s.pending(id);
  if (tool.kind !== 'tool' || !tool.ask) throw Error('Missing approval');
  await s.call(`chats/${id}/messages`, { text: '/plan' });
  await s.call(`chats/${id}/messages`, { text: 'mode' });
  await s.call(`chats/${id}/asks/${tool.ask.requestId}`, { decision: 'once' });
  await s.wait(id);
  expect(s.chat(id)?.preview).toBe('plan fresh');
});

test('an oversized permissions request never offers approval for a partial scope', async () => {
  const s = boot(),
    id = await s.start('permissions');
  await s.wait(id);
  expect(s.chat(id)?.preview).toBe('denied');
  expect(s.pending(id)).toEqual([]);
});

test.each(['/review', 'auto compact'])(
  'a message sent during %s runs once after the exclusive turn finishes',
  async (prompt) => {
    const s = boot(),
      id = await s.start(prompt);
    await vi.waitFor(() => expect(s.chat(id)?.contextUsed).toBe(15));
    await s.call(`chats/${id}/messages`, { text: 'mode' });
    await s.wait(id);
    expect(s.items(id).flatMap((i) => (i.kind === 'message' && i.by === 'bot' ? [i.text] : []))).toEqual([
      prompt === '/review' ? 'review complete' : 'compact complete',
      'default fresh',
    ]);
  },
);

test('invalid tool arguments cannot silently select the current chat', async () => {
  const s = boot(),
    id = await s.start('bad argument');
  await s.wait(id);
  expect(s.chat(id)?.preview).toContain('chaat');
  expect(s.chat(id)?.title).not.toBe('Wrong target');
});

test('cancel a timer, then interrupt a background job by restarting', async () => {
  const s = boot(),
    id = await s.start('timer');
  await s.wait(id, 'background');
  const [timer] = s.pending(id);
  await s.call(`chats/${id}/jobs/${timer.id}/cancel`, {});
  await s.wait(id);
  await s.call(`chats/${id}/messages`, { text: 'timer' });
  await s.wait(id, 'background');
  s.restart();
  expect(s.pending(id)).toEqual([]);
  expect(
    s
      .items(id)
      .filter((i) => i.kind === 'tool')
      .map((i) => i.job?.status),
  ).toEqual(['cancelled', 'error']);
});

test('automation runs with the saved bot, tier and model, including newly advertised levels', async () => {
  const s = boot();
  const a = await s.call('automations', {
    engine: 'codex',
    on: false,
    text: 'daily',
    time: '09:00',
    days: [1],
    botId: 'acobot',
    access: 'ask',
    model: 'astra',
    reasoning: 'ultra',
    speed: 'priority',
  });
  const { id } = await s.call(`automations/${a.id}/run`, {});
  await s.wait(id);
  expect(s.chat(id)).toMatchObject({
    engine: 'codex',
    botId: 'acobot',
    automationId: a.id,
    preview: 'astra ultra priority undefined',
  });
  await s.call(`chats/${id}/model`, { model: 'small' });
  await s.call(`chats/${id}/reasoning`, { reasoning: 'persistent' });
  await s.call(`chats/${id}/messages`, { text: 'long run' });
  await s.wait(id);
  expect(s.chat(id)?.preview).toContain('small persistent null');
});

test('an approval reaches the phone as its command, and stopping or deleting a busy chat sends nothing more', async () => {
  const s = boot();
  const service = await pushService(s.home);
  onTestFinished(service.close);
  const phone = service.phone();
  await s.call('push', phone.subscription);
  phone.notes.length = 0;
  const asked = await s.start('ask');
  await s.wait(asked, 'needs');
  await vi.waitFor(() => expect(phone.notes).toHaveLength(1));
  expect(phone.notes[0].body).toBe('Needs approval: echo ok');
  await s.call(`chats/${asked}/stop`, {});
  const other = await s.start('ask');
  await s.wait(other, 'needs');
  await s.call(`chats/${other}/delete`, {});
  await vi.waitFor(() => expect(phone.notes).toHaveLength(2));
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(phone.notes.map((note) => note.path)).toEqual([`/?c=${asked}`, `/?c=${other}`]);
  // Work a restart cuts off is said once.
  const third = await s.start('ask');
  await s.wait(third, 'needs');
  await vi.waitFor(() => expect(phone.notes).toHaveLength(3));
  s.restart();
  await vi.waitFor(() => expect(phone.notes).toHaveLength(4));
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(phone.notes.slice(3)).toMatchObject([{ body: expect.stringMatching(/^Failed: The server restarted/) }]);
});
