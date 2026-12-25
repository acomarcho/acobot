import { expect, test } from 'vite-plus/test';
import { loadItems, saveItem } from './db.ts';
import { recording } from './fixtures/recording.ts';
import { MODEL, fakeOpencode, boot, browser, until } from './fixtures/harness.ts';

test.each([false, true])(
  'a restored shell cleared outside the event stream stops counting (late report: %s)',
  async (late) => {
    const fake = fakeOpencode('chat');
    const one = await boot(fake.oc);
    const { body: chat } = await one.post('/api/chats', { text: 'install', files: [], model: MODEL });
    await until(() => one.server.runner.chat(chat.id)?.status === 'idle');
    one.server.close();

    const next = fakeOpencode('chat');
    const sessionID = fake.sessionId();
    const shell = {
      kind: 'shell',
      id: 'sh_install',
      shellID: 'sh_install',
      command: 'install',
      sessionID,
      status: 'running',
      time: { started: 42 },
    } as const;
    const build = { ...shell, id: 'sh_build', shellID: 'sh_build', command: 'build' };
    next.oc.client.experimental.job.list = async () => [shell, build];
    const two = await boot(next.oc, one.db);
    const b = await browser(two.base);
    await b.open(chat.id);
    const id = 'job:sh_install:42';
    await until(() => b.items.has(id));
    next.emit({ type: 'session.execution.started', data: { sessionID } });
    const card = loadItems(one.db, chat.id).find((item) => item.id === id);
    if (card?.kind !== 'tool' || !card.job) throw new Error('Expected restored shell');
    saveItem(one.db, chat.id, {
      ...card,
      state: 'failed',
      job: { ...card.job, status: 'cancelled' },
      output: 'Cleared',
    });
    next.oc.client.experimental.job.list = async () => [build];
    if (late) {
      next.emit({
        type: 'session.synthetic',
        data: { sessionID, metadata: { jobID: shell.id, state: 'cancelled' }, text: 'Late report' },
      });
      next.emit({ type: 'experimental.job.updated', data: { info: shell } });
    }
    next.emit({ type: 'session.execution.succeeded', data: { sessionID } });
    expect(two.server.runner.chat(chat.id)?.status).toBe('background');
    expect((await two.post(`/api/chats/${chat.id}/jobs/${id}/cancel`, {})).status).toBe(404);
    next.emit({ type: 'experimental.job.updated', data: { info: { ...build, status: 'completed' } } });
    await until(() => b.chats.get(chat.id)?.status === 'idle');
    expect(b.items.get(id)).toMatchObject({ output: 'Cleared', job: { status: 'cancelled' } });
  },
);

test('background review outlives the reply and stays connected after restart', async () => {
  const fake = fakeOpencode('background');
  const one = await boot(fake.oc);
  const b = await browser(one.base);
  const { body: chat } = await one.post('/api/chats', { text: 'review', files: [], model: MODEL });
  await b.open(chat.id);
  await until(() => b.items.has('call_review'));
  expect(b.chats.get(chat.id)?.status).toBe('background');
  expect(b.items.get('call_review')).toMatchObject({ state: 'running', job: { id: 'job_review' } });
  one.server.close();
  const next = fakeOpencode('chat');
  const info = {
    ...recording('background').find((e) => e.type === 'experimental.job.updated').data.info,
    sessionID: fake.sessionId(),
  };
  next.oc.client.experimental.job.list = async () => [info];
  const two = await boot(next.oc, one.db);
  const c = await browser(two.base);
  await c.open(chat.id);
  next.emit({ type: 'session.tool.input.started', data: { sessionID: 'ses_child', name: 'shell', id: 'check' } });
  await until(() => c.items.has('check'));
  expect(c.items.get('check')).toMatchObject({ parent: 'call_review' });
  expect((await two.post('/api/chats/wrong/jobs/call_review/cancel', {})).status).toBe(404);
  expect((await two.post('/api/chats/' + chat.id + '/jobs/call_review/cancel', {})).status).toBe(200);
  expect(next.calls.cancel).toEqual([{ id: 'job_review' }]);
  next.emit({ type: 'experimental.job.updated', data: { info: { ...info, status: 'cancelled' } } });
  await until(() => c.chats.get(chat.id)?.status === 'idle');
  expect(c.items.get('call_review')).toMatchObject({ state: 'failed', job: { status: 'cancelled' } });
});

test('a resumed reviewer gets a separate card and Stop button after reconnect', async () => {
  const fake = fakeOpencode('background');
  const one = await boot(fake.oc);
  const { body: chat } = await one.post('/api/chats', { text: 'review', files: [], model: MODEL });
  await until(() => one.server.runner.chat(chat.id)?.status === 'background');
  one.server.close();
  const next = fakeOpencode('chat');
  const started = 1792990826000;
  const info = {
    ...recording('background').find((e) => e.type === 'experimental.job.updated').data.info,
    sessionID: fake.sessionId(),
    description: 'Review again',
    time: { started },
  };
  next.oc.client.experimental.job.list = async () => [info];
  next.oc.client.message.list = async () => ({
    cursor: {},
    data: [1, -1].map((offset) => ({
      type: 'synthetic' as const,
      id: 'msg_' + offset,
      time: { created: started + offset },
      text: offset > 0 ? 'New report' : 'First report',
      metadata: { source: 'subagent', childID: 'ses_child', state: 'completed' },
    })),
  });
  const two = await boot(next.oc, one.db);
  const c = await browser(two.base);
  await c.open(chat.id);
  const path = '/api/chats/' + chat.id + '/jobs/';
  expect((await two.post(path + 'call_review/cancel', {})).status).toBe(404);
  const id = 'job:job_review:' + started;
  expect(c.items.get(id)).toMatchObject({ detail: 'Review again', job: { started, status: 'running' } });
  await until(() =>
    loadItems(one.db, chat.id).some((t) => t.id === 'call_review' && t.kind === 'tool' && t.output === 'First report'),
  );
  expect((await two.post(path + encodeURIComponent(id) + '/cancel', {})).status).toBe(200);
  expect(next.calls.cancel).toEqual([{ id: 'job_review' }]);
});

test('reconnect recovers a missed report and discovers a shell that started offline', async () => {
  const fake = fakeOpencode('background');
  const one = await boot(fake.oc);
  const { body: chat } = await one.post('/api/chats', { text: 'review', files: [], model: MODEL });
  await until(() => one.server.runner.chat(chat.id)?.status === 'background');
  one.server.close();

  const next = fakeOpencode('chat');
  const sessionID = 'ses_child';
  const info = {
    kind: 'shell',
    id: 'sh_test',
    shellID: 'sh_test',
    command: 'build',
    sessionID,
    status: 'running',
    time: { started: 42 },
  } as const;
  next.oc.client.experimental.job.list = async () => [info];
  let reads = 0;
  next.oc.client.message.list = async () => {
    if (reads++ < 2) throw new Error('Temporary outage');
    return {
      cursor: {},
      data: [
        {
          type: 'synthetic',
          id: 'msg_report',
          time: { created: 1792990825000 },
          text: '<background-result kind="subagent">Review complete</background-result>',
          metadata: { source: 'subagent', childID: 'ses_child', state: 'completed' },
        },
      ],
    };
  };
  next.oc.client.shell.output = async ({ cursor }) => ({
    location: { directory: one.home },
    data: {
      output: cursor === 904 ? 'latest line' : 'first lines',
      cursor: cursor ? 5000 : 4096,
      size: 5000,
      truncated: false,
    },
  });
  const two = await boot(next.oc, one.db);
  const c = await browser(two.base);
  await c.open(chat.id);
  expect(c.chats.get(chat.id)?.status).toBe('background');
  await until(() => c.items.get('call_review')?.kind === 'tool' && reads === 3);
  expect(loadItems(one.db, chat.id).find((t) => t.id === 'call_review')).toMatchObject({
    state: 'done',
    output: 'Review complete',
  });
  const output = await fetch(two.base + '/api/chats/' + chat.id + '/jobs/job%3Ash_test%3A42/output');
  expect(await output.json()).toEqual({ output: 'latest line' });
  next.emit({ type: 'experimental.job.updated', data: { info: { ...info, status: 'completed' } } });
  await until(() => c.chats.get(chat.id)?.status === 'idle');
});

test('a server without the jobs API still streams ordinary replies', async () => {
  const fake = fakeOpencode('chat');
  fake.oc.client.experimental.job.list = async () => {
    throw new Error('Unknown endpoint');
  };
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'hello', files: [], model: MODEL });
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect([...b.items.values()].some((i) => i.kind === 'message' && i.by === 'bot')).toBe(true);
});
