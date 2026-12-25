import { expect, test, vi } from 'vite-plus/test';
import { codexServer } from './fixtures/codex-server.ts';

test('Codex catalog, skill, speed, native thread resume and compact', async () => {
  const s = codexServer();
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
  const s = codexServer(),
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
  const s = codexServer(),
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
  const s = codexServer(),
    id = await s.start('/plan');
  await s.wait(id);
  s.restart();
  await s.call(`chats/${id}/messages`, { text: 'mode' });
  await s.wait(id);
  expect(s.chat(id)).toMatchObject({ plan: true, preview: 'plan fresh' });
});

test('a native turn can be steered between acceptance and the start notification', async () => {
  const s = codexServer(),
    id = await s.start('slow start');
  await vi.waitFor(() => expect(s.chat(id)?.contextUsed).toBe(1));
  await s.call(`chats/${id}/messages`, { text: 'new instruction' });
  await s.wait(id);
  expect(s.chat(id)?.preview).toBe('steered: new instruction');
});

test.each([
  ['model', 'small persistent null'],
  ['reasoning', 'astra null priority'],
  ['speed', 'astra ultra null'],
])('a follow-up with changed %s waits for a new native turn', async (setting, expected) => {
  const s = codexServer(),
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
  const s = codexServer(),
    id = await s.start('slow start');
  await vi.waitFor(() => expect(s.chat(id)?.contextUsed).toBe(1));
  await s.call(`chats/${id}/messages`, { text: 'just in time' });
  await s.wait(id);
  expect(s.items(id).flatMap((i) => (i.kind === 'message' && i.by === 'bot' ? [i.text] : []))).toEqual([
    'Original reply',
    'Follow-up reply',
  ]);
});

test('a task behind /plan waits for the new mode instead of steering the previous turn', async () => {
  const s = codexServer(),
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

test.each(['/review', 'auto compact'])(
  'a message sent during %s runs once after the exclusive turn finishes',
  async (prompt) => {
    const s = codexServer(),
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
  const s = codexServer(),
    id = await s.start('bad argument');
  await s.wait(id);
  expect(s.chat(id)?.preview).toContain('chaat');
  expect(s.chat(id)?.title).not.toBe('Wrong target');
});

test('cancel a timer, then interrupt a background job by restarting', async () => {
  const s = codexServer(),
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
  const s = codexServer();
  const a = await s.call('automations', {
    engine: 'codex',
    on: false,
    text: 'daily',
    cron: '0 9 * * 2',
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
