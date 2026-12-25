import { expect, test, vi, onTestFinished } from 'vite-plus/test';
import { createApp } from './server.ts';
import { openDb, loadItems } from './db.ts';
import { recording } from './fixtures/recording.ts';
import { pushService } from './fixtures/push-service.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { opening, pendingItems } from './pages.ts';
import { chats } from './schema.ts';
import {
  createSdkMcpServer,
  query,
  deleteSession,
  type Options,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

vi.mock('@anthropic-ai/claude-agent-sdk', async (original) => {
  const sdk = await original<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return { ...sdk, createSdkMcpServer: vi.fn(sdk.createSdkMcpServer), query: vi.fn(), deleteSession: vi.fn() };
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}
// Run through the HTTP handlers and the real Claude runner. Only the SDK transport is replaced.
function serve(
  play: (options: Options, message: SDKUserMessage, interrupted: Promise<void>) => AsyncGenerator<unknown>,
  signedIn = true,
) {
  const home = mkdtempSync(join(tmpdir(), 'acobot-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const db = openDb(':memory:');
  const deps = { db, home, uploads: home, artifacts: home, models: home, bots: home, push: join(home, 'push.json') };
  const { app, runner, automations } = createApp(deps);
  const post = (path: string, body: unknown) =>
    app.request('http://localhost/api/' + path, {
      method: 'POST',
      headers: { host: 'localhost' },
      body: JSON.stringify(body),
    });
  const start = async () => {
    const response = await post('chats', { engine: 'claude', text: 'check later' });
    expect(response.status).toBe(200);
    return ((await response.json()) as { id: string }).id;
  };
  const interrupts = vi.fn();
  vi.mocked(query).mockImplementation(({ prompt, options }) => {
    const cut = gate();
    return {
      accountInfo: async () =>
        signedIn ? { email: 'test@example.org' } : { apiProvider: 'firstParty', tokenSource: 'none' },
      supportedModels: async () => [
        { value: 'sonnet', displayName: 'Sonnet', resolvedModel: 'sonnet', supportedEffortLevels: ['high'] },
        { value: 'haiku', displayName: 'Haiku' },
      ],
      supportedCommands: async () => [],
      close() {},
      async interrupt() {
        interrupts();
        cut.resolve();
      },
      async *[Symbol.asyncIterator]() {
        if (typeof prompt === 'string') {
          yield { type: 'result', subtype: 'success', result: 'Test title' };
          return;
        }
        for await (const message of prompt) {
          yield { type: 'system', subtype: 'init', session_id: options?.resume ?? crypto.randomUUID() };
          yield* play(options!, message, cut.promise);
        }
      },
    } as unknown as ReturnType<typeof query>;
  });
  return { home, post, start, runner, db, deps, automations, interrupts };
}

test.each(['wakeup', 'background'])('Claude continues the same chat after %s', async (name) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const fire = gate();
  const waiting = gate();
  const { start, runner, db } = serve(async function* (options) {
    for (const msg of recording('claude-' + name)) {
      if (msg._stop) {
        await options!.hooks!.Stop![0].hooks[0]({ hook_event_name: 'Stop', ...msg._stop }, undefined, {
          signal: new AbortController().signal,
        });
        continue;
      }
      yield msg;
      if (msg.type === 'result') {
        waiting.resolve();
        await fire.promise;
      }
    }
  });
  const chat = { id: await start() };
  await waiting.promise;
  expect(runner.chat(chat.id)).toMatchObject({ engine: 'claude', status: 'background' });
  expect(runner.chat(chat.id)?.pending?.length).toBe(1);
  expect(runner.chat(chat.id)?.contextUsed).toBeGreaterThan(0);
  vi.advanceTimersByTime(60 * 60_000);
  fire.resolve();
  await vi.waitFor(() => expect(runner.chat(chat.id)?.status).toBe('idle'));
  expect(loadItems(db, chat.id).at(-1)).toMatchObject({
    kind: 'message',
    by: 'bot',
    text: name === 'wakeup' ? 'woke' : 'All done',
  });
  await runner.stop(chat.id);
});

const done = { type: 'result', subtype: 'success', is_error: false };
test('model discovery, chat and background text use the installed Claude Code', async () => {
  const { runner, start } = serve(async function* () {
    yield done;
  });
  const queries = vi.mocked(query).mockClear();
  const id = await start();
  await vi.waitFor(() =>
    expect(runner.chat(id)).toMatchObject({ status: 'idle', title: 'Test title', model: 'sonnet' }),
  );
  for (const [{ options }] of queries.mock.calls) expect(options?.pathToClaudeCodeExecutable).toBe('claude');
  await runner.stop(id);
});

test('nested approvals and questions survive reopening, including a long command', async () => {
  const command = 'echo ' + 'x'.repeat(20001) + ' end';
  const replies: unknown[] = [];
  const { db, runner, post, start } = serve(async function* (opts) {
    const signal = new AbortController().signal;
    yield {
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'agent', name: 'Agent', input: { description: 'check' } }] },
    };
    yield {
      type: 'assistant',
      parent_tool_use_id: 'agent',
      message: { content: [{ type: 'tool_use', id: 'run', name: 'Bash', input: { command } }] },
    };
    replies.push(
      await opts.canUseTool!(
        'Bash',
        { command },
        {
          requestId: crypto.randomUUID(),
          toolUseID: 'run',
          signal,
          suppressAlwaysAllowRule: true,
          suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' }],
        },
      ),
    );
    yield {
      type: 'user',
      parent_tool_use_id: 'agent',
      message: { content: [{ type: 'tool_result', tool_use_id: 'run', content: 'ok' }] },
    };
    replies.push(
      await opts.canUseTool!(
        'AskUserQuestion',
        { questions: [{ header: 'Pick', question: 'Which?', options: [{ label: 'One' }, { label: 'Two' }] }] },
        { requestId: crypto.randomUUID(), toolUseID: 'pick', signal },
      ),
    );
    yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent', content: 'finished' }] } };
    yield done;
  });
  const id = await start();
  await vi.waitFor(() => expect(runner.chat(id)?.status).toBe('needs'));
  expect(opening(db, id, runner.live(id)).items).toContainEqual(
    expect.objectContaining({
      parent: 'agent',
      detail: command.slice(0, 300),
      input: expect.stringContaining(' end'),
      ask: expect.objectContaining({ state: 'pending', canAlways: false }),
    }),
  );
  expect((await post('chats/' + id + '/asks/run', { decision: 'always' })).status).toBe(404);
  expect((await post('chats/' + id + '/asks/run', { decision: 'once' })).status).toBe(200);
  await vi.waitFor(() => expect(pendingItems(db, id).some((i) => i.kind === 'form')).toBe(true));
  expect((await post('chats/' + id + '/forms/pick', { answer: { 'Which?': 'Two' } })).status).toBe(200);
  await vi.waitFor(() => expect(runner.chat(id)?.status).toBe('idle'));
  expect(replies).toMatchObject([
    { behavior: 'allow' },
    { behavior: 'allow', updatedInput: { answers: { 'Which?': 'Two' } } },
  ]);
  expect(pendingItems(db, id)).toEqual([]);
  expect(loadItems(db, id)).toContainEqual(
    expect.objectContaining({ id: 'run', detail: command.slice(0, 300), output: 'ok', state: 'done' }),
  );
  await runner.stop(id);
});

test('in Ask first, Claude saves memory through save_memory without asking, but editing the folder asks', async () => {
  const replies: unknown[] = [];
  const use = (opts: Options, name: string, input: Record<string, unknown>) =>
    opts.canUseTool!(name, input, {
      requestId: crypto.randomUUID(),
      toolUseID: crypto.randomUUID(),
      signal: new AbortController().signal,
    });
  const { deps, runner, start } = serve(async function* (opts) {
    const memory = join(deps.bots, 'acobot', 'memories');
    replies.push(await use(opts, 'mcp__acobot__save_memory', { file: 'ROCKET.md', text: '- Ships on Fridays.' }));
    // Chats from before the folder still write the old file. acobot sorts what they add.
    replies.push(
      await use(opts, 'Write', { file_path: join(memory, '..', 'MEMORY.md'), content: '- Ships on Fridays.\n' }),
    );
    // The folder itself is only written through save_memory, which checks the rules.
    void use(opts, 'Write', { file_path: join(memory, 'ROCKET.md'), content: '- Ships on Fridays.\n' });
    yield done;
  });
  const id = await start();
  await vi.waitFor(() => expect(runner.chat(id)?.status).toBe('needs'));
  expect(replies).toMatchObject([{ behavior: 'allow' }, { behavior: 'allow' }]);
  await runner.stop(id);
});

test('stop and resume use the original Claude conversation, then compact and delete it', async () => {
  const launches: Options[] = [];
  const { db, runner, start, deps } = serve(async function* (opts, msg) {
    launches.push(opts);
    if (msg.message.content === '/compact')
      yield { type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 18866, post_tokens: 2470 } };
    yield done;
  });
  const id = await start();
  await vi.waitFor(() => expect(runner.chat(id)?.status).toBe('idle'));
  const session = db.select().from(chats).get()!.sessionId;
  await runner.stop(id);
  await runner.send(id, { text: '/compact', files: [] });
  await vi.waitFor(() => expect(runner.chat(id)?.contextUsed).toBe(2470));
  expect(launches[1].resume).toBe(session);
  expect(launches[1].systemPrompt).toEqual(launches[0].systemPrompt);
  expect(loadItems(db, id)).toContainEqual(
    expect.objectContaining({ kind: 'notice', text: expect.stringContaining('2470') }),
  );
  await runner.remove(id);
  expect(deleteSession).toHaveBeenCalledWith(session, { dir: deps.home });
});

test('a restart expires pending prompts and explains the interruption', async () => {
  const { deps, db, runner, start } = serve(async function* (opts) {
    await opts.canUseTool!(
      'Bash',
      { command: 'pwd' },
      { requestId: crypto.randomUUID(), toolUseID: 'ask', signal: new AbortController().signal },
    );
    yield done;
  });
  const id = await start();
  await vi.waitFor(() => expect(runner.chat(id)?.status).toBe('needs'));
  const restarted = createApp(deps);
  expect(restarted.runner.chat(id)?.status).toBe('idle');
  expect(pendingItems(db, id)).toEqual([]);
  expect(loadItems(db, id).at(-1)).toMatchObject({ kind: 'error', text: expect.stringContaining('restarted') });
  await runner.stop(id);
});

test('a stopped Claude chat retained after a failed group deletion no longer waits for approval', async () => {
  const { db, runner, start } = serve(async function* (opts) {
    await opts.canUseTool!(
      'Bash',
      { command: 'pwd' },
      { requestId: crypto.randomUUID(), toolUseID: 'ask', signal: new AbortController().signal },
    );
    yield done;
  });
  const id = await start();
  await vi.waitFor(() => expect(runner.chat(id)?.status).toBe('needs'));
  await runner.groups.run('create_group', { name: 'Review' }, 'ask', id);
  const group = runner.groups.list()[0].id;
  await runner.groups.run('move_chat', { group }, 'ask', id);
  vi.mocked(deleteSession).mockRejectedValueOnce(new Error('Permission denied'));
  await expect(runner.groups.run('delete_group', { group, deleteChats: true }, 'ask', id)).rejects.toThrow(
    'Permission denied',
  );
  expect(runner.chat(id)).toMatchObject({ groupId: group, status: 'idle' });
  expect(pendingItems(db, id)).toEqual([]);
});

test('Claude can start, read and message a chat and manage its own automations', async () => {
  const { start, runner, automations, post } = serve(async function* () {
    yield done;
  });
  await post('settings', { engine: 'claude', defaultModel: 'haiku' });
  const first = await start();
  await vi.waitFor(() => expect(runner.chat(first)?.status).toBe('idle'));
  const { instance } = vi.mocked(createSdkMcpServer).mock.results.at(-1)!.value as ReturnType<
    typeof createSdkMcpServer
  >;
  // Go through the SDK's validation, including how it handles omitted and unknown fields.
  const transport: Parameters<typeof instance.connect>[0] = {
    async start() {},
    async close() {},
    async send() {},
  };
  await instance.connect(transport);
  let id = 0;
  async function call(name: string, args = {}) {
    const result = await new Promise<unknown>((resolve) => {
      transport.send = async (message) => resolve(message);
      transport.onmessage!({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } });
    });
    const reply = z
      .object({
        result: z.object({ isError: z.boolean().optional(), content: z.array(z.object({ text: z.string() })) }),
      })
      .parse(result).result;
    if (reply.isError) throw new Error(reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  }
  const choices = await call('list_models');
  expect(choices).toMatchObject({
    engine: 'claude',
    default: 'haiku',
    models: [
      { id: 'sonnet', levels: ['high'] },
      { id: 'haiku', levels: [] },
    ],
  });
  const { group } = await call('create_group', { name: 'Build' });
  await expect(call('move_chat', { group, chat: 'wrong' })).rejects.toThrow();
  expect(runner.chat(first)?.groupId).toBeNull();
  await call('move_chat', { group });
  const { chat } = await call('start_chat', {
    group,
    text: 'Check the build',
    model: choices.models[0].id,
    reasoning: 'high',
  });
  expect(runner.chat(chat)).toMatchObject({ engine: 'claude', model: 'sonnet', reasoning: 'high' });
  await expect(call('start_chat', { text: 'Review', engine: 'opencode' })).rejects.toThrow(/OpenCode is not running/);
  await vi.waitFor(() => expect(runner.chat(chat)?.status).toBe('idle'));
  expect(await call('list_chats')).toContainEqual(expect.objectContaining({ chat, group }));
  await call('rename_group', { group, name: 'Check' });
  expect(await call('list_groups')).toMatchObject([{ group, name: 'Check', chats: expect.any(Array) }]);
  await call('remove_chat_from_group', {});
  expect(runner.chat(first)?.groupId).toBeNull();
  await call('delete_group', { group });
  expect(runner.chat(chat)?.groupId).toBeNull();
  await call('rename_chat', { title: 'Build owner' });
  await call('rename_chat', { chat, title: 'Build results' });
  expect(runner.chat(first)?.title).toBe('Build owner');
  expect(runner.chat(chat)?.title).toBe('Build results');
  await call('send_message', { chat, text: 'Check again' });
  await vi.waitFor(() => expect(runner.chat(chat)?.status).toBe('idle'));
  expect((await call('read_chat', { chat })).items.at(-1).text).toContain('Check again');
  const { chat: spare } = await call('start_chat', { text: 'Throwaway' });
  await vi.waitFor(() => expect(runner.chat(spare)?.status).toBe('idle'));
  expect(await call('delete_chat', { chat: spare })).toEqual({ chat: spare, deleted: true });
  expect(runner.chat(spare)).toBeUndefined();
  const job = await call('create_automation', { text: 'Report', cron: '0 9 * * 1' });
  expect(job).toMatchObject({ engine: 'claude', model: 'haiku', access: 'ask' });
  expect(await call('list_automations')).toEqual([job]);
  await call('edit_automation', { id: job.id, on: false });
  expect(automations.find(job.id)?.nextAt).toBeNull();
  await call('delete_automation', { id: job.id });
  expect(automations.list()).toEqual([]);
  const cleanup = await call('create_group', { name: 'Completed' });
  await call('move_chat', { group: cleanup.group, chats: [first, chat] });
  vi.mocked(deleteSession).mockImplementationOnce(async (id) => {
    throw new Error(`Session ${id} not found in project directory`);
  });
  await call('delete_group', { group: cleanup.group, deleteChats: true });
  expect(runner.chat(first)).toBeUndefined();
  expect(runner.chat(chat)).toBeUndefined();
});

test('Claude chats get the long context window and remember the size Claude reports', async () => {
  const launches: Options[] = [];
  const { runner, start } = serve(async function* (opts) {
    launches.push(opts);
    yield {
      ...done,
      modelUsage: { 'claude-haiku-4-5': { contextWindow: 200_000 }, sonnet: { contextWindow: 200_000 } },
    };
  });
  const { models } = await runner.models('claude');
  expect(models.map((m) => m.context)).toEqual([1_000_000, 1_000_000]);
  const id = await start();
  await vi.waitFor(() => expect(runner.chat(id)?.contextWindow).toBe(200_000));
  expect(launches[0].settings).not.toHaveProperty('env');
  await runner.stop(id);
});

test('Claude default, effort and scheduled runs stay separate from OpenCode', async () => {
  const { runner, post, start, automations } = serve(async function* () {
    yield done;
  });
  expect((await post('settings', { engine: 'claude', defaultModel: 'haiku' })).status).toBe(200);
  const id = await start();
  expect(runner.chat(id)?.model).toBe('haiku');
  expect((await post('chats/' + id + '/reasoning', { reasoning: 'high' })).status).toBe(400);
  expect((await post('chats/' + id + '/model', { model: 'opencode/model' })).status).toBe(400);
  const body = {
    engine: 'claude',
    text: 'check',
    model: 'sonnet',
    reasoning: 'high',
    access: 'ask',
    botId: 'acobot',
    on: true,
    cron: '0 9 * * 1',
  };
  expect((await post('automations', body)).status).toBe(200);
  const [automation] = automations.list();
  const first = await automations.run(automation);
  const second = await automations.run(automation);
  expect(first.id).not.toBe(second.id);
  expect(first).toMatchObject({ engine: 'claude', model: 'sonnet', reasoning: 'high', automationId: automation.id });
  for (const chat of [id, first.id, second.id]) await runner.stop(chat);
});

test('a signed out Claude account explains how to sign in', async () => {
  const { runner, post } = serve(async function* () {
    yield done;
  }, false);
  expect((await runner.models('claude')).error).toContain('signed out');
  expect((await post('chats', { engine: 'claude', text: 'test' })).status).toBe(503);
});

test('a failed wakeup clears the one-time schedule and shows the error', async () => {
  const { runner, db, start } = serve(async function* (options) {
    const stop = recording('claude-wakeup').find((msg) => msg._stop)._stop;
    await options.hooks!.Stop![0].hooks[0]({ hook_event_name: 'Stop', ...stop }, undefined, {
      signal: new AbortController().signal,
    });
    yield done;
    yield { type: 'result', subtype: 'success', is_error: true, result: 'Service unavailable' };
  });
  const id = await start();
  await vi.waitFor(() => expect(runner.chat(id)).toMatchObject({ status: 'idle', pending: null }));
  expect(loadItems(db, id).at(-1)).toMatchObject({ kind: 'error', text: 'Service unavailable' });
  await runner.stop(id);
});

// Claude Code reads a plain message between tool calls by itself, but holds a /command until the whole run is over.
// It also runs a call while Claude is still writing the rest of the reply, so a call can come back before the next.
test.each([
  { text: '/kickoff go', cuts: 1 },
  { text: 'go', cuts: 0 },
])('$text sent mid-run is read once the reply and its calls are done', async ({ text, cuts }) => {
  const sent = gate();
  const seen: unknown[] = [];
  const stream = (type: string) => ({ type: 'stream_event', event: { type } });
  const tool = (id: string) => ({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'sleep 1' } }] },
  });
  const result = (id: string) => ({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
  });
  const { db, runner, post, start, interrupts } = serve(async function* (_, msg, interrupted) {
    const cut = () => seen.push(interrupts.mock.calls.length);
    seen.push(msg.message.content);
    if (msg.message.content !== 'check later') return yield done;
    yield stream('message_start');
    yield tool('one');
    await sent.promise;
    yield result('one');
    cut();
    yield tool('two');
    yield stream('message_stop');
    cut();
    yield result('two');
    cut();
    if (!cuts) return yield done;
    await interrupted;
    // A call that had already started when the cut came still reports back.
    yield tool('three');
    yield result('three');
    cut();
    yield { type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } };
    yield {
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      terminal_reason: 'aborted_streaming',
      errors: [],
    };
  });
  const id = await start();
  await vi.waitFor(() => expect(loadItems(db, id).some((i) => i.kind === 'tool')).toBe(true));
  expect((await post('chats/' + id + '/messages', { text, files: [] })).status).toBe(200);
  sent.resolve();
  await vi.waitFor(() => expect(seen.at(-1)).toBe(text));
  await vi.waitFor(() => expect(runner.chat(id)?.status).toBe('idle'));
  expect(seen).toEqual(['check later', 0, 0, cuts, ...(cuts ? [1] : []), text]);
  expect(loadItems(db, id).filter((i) => i.kind === 'notice' || i.kind === 'error')).toEqual([]);
  expect(runner.chat(id)?.unread).toBe(true);
  await runner.stop(id);
});

test('a reply with work left running notifies, and so does the result, but not the moment in between', async () => {
  const { home, post, start, runner } = serve(async function* (options) {
    for (const msg of recording('claude-background')) {
      if (msg._stop) {
        const { signal } = new AbortController();
        await options!.hooks!.Stop![0].hooks[0]({ hook_event_name: 'Stop', ...msg._stop }, undefined, { signal });
      } else yield msg;
      // Long enough for each step to count, as in life.
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  });
  const service = await pushService(home);
  onTestFinished(service.close);
  const phone = service.phone();
  expect((await post('push', phone.subscription)).status).toBe(200);
  phone.notes.length = 0;
  const id = await start();
  await vi.waitFor(() => expect(phone.notes).toHaveLength(2));
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(runner.chat(id)?.status).toBe('idle');
  expect(phone.notes.map(({ body, alert }) => ({ body, alert }))).toEqual([
    { body: 'Started', alert: true },
    { body: 'All done', alert: true },
  ]);
});
