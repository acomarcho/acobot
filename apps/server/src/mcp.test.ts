import { chmodSync, cpSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { expect, test, vi } from 'vite-plus/test';
import { loadItems } from './db.ts';
import { MODEL, fakeOpencode, closers, boot, linked, until } from './fixtures/harness.ts';

test('CLI, MCP, UI and internal tools share paired threads and access checks', async () => {
  const { vm, work } = await linked();
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const bin = fileURLToPath(new URL('./cli.ts', import.meta.url));
  const env = { ACOBOT_PORT: String(vm.server.port), PATH: process.env.PATH! };
  async function cli(...args: string[]) {
    const { stdout } = await promisify(execFile)(process.execPath, [bin, ...args, '--json'], { env });
    return JSON.parse(stdout);
  }
  const client = new Client({ name: 'acobot-test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, 'mcp'], env }));
  try {
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'list_chats',
        'start_chat',
        'list_groups',
        'wait_chat',
        'list_automations',
        'list_machines',
      ]),
    );
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    const machine = 'work';
    const { group } = await cli('groups', 'create', 'Batch', '--machine', machine);
    const { chat } = await cli('threads', 'create', '--machine', machine, 'Investigate this bug', '--group', group);
    const id = chat.split(':')[1];
    expect(chat).toBe(work.id + ':' + id);
    expect(vm.server.runner.chat(id)).toBeUndefined();
    expect(work.server.runner.chat(id)?.groupId).toBe(group);
    const done = await call('wait_chat', { chat });
    expect(done.isError).toBeFalsy();
    expect(JSON.stringify(done.content)).toContain('Hello there, how are you?');
    expect(await vm.engine.useTool('list_chats', { machine })).toContainEqual(expect.objectContaining({ chat }));
    expect(await cli('threads', 'search', 'Investigate', '--machine', machine)).toContainEqual(
      expect.objectContaining({ chat }),
    );
    expect(await cli('threads', 'read', chat)).toMatchObject({ status: 'idle', items: expect.any(Array) });
    expect((await cli('threads', 'read', chat, '--limit', '1')).items).toHaveLength(1);
    expect(await cli('threads', 'rename', chat, 'New title')).toMatchObject({ chat, title: 'New title' });
    expect((await call('send_message', { chat, text: 'Continue working' })).isError).toBeFalsy();
    expect(JSON.stringify(loadItems(work.db, id))).toContain('Continue working');
    await vm.post(vm.remote + '/api/chats/' + id + '/access', { access: 'full' });
    expect((await call('delete_chat', { chat })).isError).toBe(true);
    await expect(cli('threads', 'send', chat, 'forbidden')).rejects.toThrow(/access/);
    await expect(cli('threads', 'send', chat, 'wrong machine', '--machine', 'unknown')).rejects.toThrow();
    expect(JSON.stringify(loadItems(work.db, id))).not.toContain('forbidden');
    expect((await call('delete_group', { group, machine, deleteChats: true })).isError).toBe(true);
    expect(work.server.runner.chat(id)).toBeDefined();
    expect((await call('pair_machine', { ssh: 'other' })).isError).toBe(true);
    expect((await call('list_automations', { machine })).isError).toBe(true);
    const job = await cli('automations', 'create', 'Check work', '--cron', '15 */6 * * *', '--on', 'false');
    expect(await cli('automations', 'edit', job.id, '--name', 'Review')).toMatchObject({
      name: 'Review',
      cron: '15 */6 * * *',
      on: false,
    });
    expect((await call('delete_automation', { id: job.id })).isError).toBeFalsy();
    expect(vm.server.automations.list()).toEqual([]);
    const full = await cli('automations', 'create', 'Protected', '--cron', '15 12 * * 1', '--access', 'full');
    expect((await call('edit_automation', { id: full.id, on: false })).isError).toBe(true);
    expect((await call('delete_automation', { id: full.id })).isError).toBe(true);
    expect(vm.server.automations.find(full.id)?.on).toBe(true);
    expect(await cli('automations', 'delete', full.id, '--access', 'full')).toEqual({ ok: true });
  } finally {
    await client.close();
  }
}, 30000);

// A standard MCP client over HTTP, sending the key when there is one.
async function overHttp(base: string, key?: string) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'acobot-test', version: '1' });
  const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers } }));
  closers.push(() => void client.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const { isError, content } = (await client.callTool({ name, arguments: args })) as any;
    if (isError) throw new Error(content[0].text);
    return JSON.parse(content[0].text);
  };
  return { client, call };
}

test.each([
  ['ask', 24],
  ['full', 26],
] as const)('MCP over HTTP with %s access offers the stdio tools and runs a chat', async (access, count) => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const mcp = access === 'full' ? { access } : undefined;
  const { base, server } = await boot(fakeOpencode('chat').oc, undefined, true, undefined, undefined, mcp);
  const { client, call } = await overHttp(base);
  const stdio = new Client({ name: 'acobot-test', version: '1' });
  const bin = fileURLToPath(new URL('./cli.ts', import.meta.url));
  const env = { ACOBOT_PORT: String(server.port), PATH: process.env.PATH! };
  await stdio.connect(
    new StdioClientTransport({ command: process.execPath, args: [bin, 'mcp', '--access', access], env }),
  );
  closers.push(() => void stdio.close());
  await client.ping();
  const { tools } = await client.listTools();
  expect(tools).toHaveLength(count);
  expect(tools).toEqual((await stdio.listTools()).tools);
  const { chat } = await call('start_chat', { text: 'hello', model: MODEL });
  expect(server.runner.chat(chat)?.access).toBe(access);
  expect(JSON.stringify(await call('wait_chat', { chat }))).toContain('Hello there, how are you?');
  await expect(call('read_chat', {})).rejects.toThrow(/chat/);
  await server.runner.setAccess(chat, 'full');
  if (access === 'full') expect(await call('delete_chat', { chat })).toEqual({ ok: true });
  else {
    await expect(call('delete_chat', { chat })).rejects.toThrow(/matching access/);
    await expect(call('pair_machine', { ssh: 'other' })).rejects.toThrow(/Tool unavailable/);
  }
});

test('MCP over HTTP needs the API key when one is set, and stays closed to other sites and paired machines', async () => {
  const { base } = await boot(fakeOpencode('chat').oc, undefined, true, undefined, undefined, { key: 'test-key' });
  const post = (headers: Record<string, string> = {}) =>
    fetch(base + '/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
  const authorization = 'Bearer test-key';
  for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: 'test-key' }] as Record<
    string,
    string
  >[]) {
    const refused = await post(headers);
    expect(refused.status).toBe(401);
    expect(refused.headers.get('www-authenticate')).toBe('Bearer');
  }
  expect((await post({ authorization })).status).toBe(200);
  expect((await post({ authorization, origin: 'https://evil.example' })).status).toBe(403);
  expect((await fetch(base + '/mcp', { headers: { authorization } })).status).toBe(405);
  await expect(overHttp(base)).rejects.toThrow();
  const { call } = await overHttp(base, 'test-key');
  expect(await call('list_chats')).toEqual([]);
  const { vm } = await linked();
  expect((await vm.post(vm.remote + '/mcp', {})).status).toBe(403);
});

test('an MCP client that disconnects ends its wait', async () => {
  const { base, post } = await boot(fakeOpencode('background').oc);
  const { client } = await overHttp(base);
  const { body: chat } = await post('/api/chats', { text: 'ask me', model: MODEL });
  const statuses = vi.spyOn(globalThis, 'fetch');
  const polls = () => statuses.mock.calls.filter(([url]) => String(url).endsWith('?status=1')).length;
  void client.callTool({ name: 'wait_chat', arguments: { chat: chat.id, timeout: 60 } }).catch(() => {});
  await until(() => polls() > 0);
  await client.close();
  await new Promise((r) => setTimeout(r, 600));
  const after = polls();
  await new Promise((r) => setTimeout(r, 1200));
  expect(polls()).toBe(after);
  statuses.mockRestore();
});

test('headless waits handle background work, a one-time wake, timeouts, and approval without granting it', async ({
  onTestFinished,
}) => {
  const { commands } = await import('./commands.ts');
  const { base, home, server } = await boot(fakeOpencode('chat').oc);
  cpSync(fileURLToPath(new URL('./fixtures/codex.mjs', import.meta.url)), join(home, 'codex'));
  chmodSync(join(home, 'codex'), 0o700);
  vi.stubEnv('PATH', home + ':' + process.env.PATH);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const tools = commands(base, 'ask', false);
  const run = async (name: string, args: Record<string, unknown>) => tools.find((t) => t.name === name)!.execute(args);
  const { chat } = (await run('start_chat', { engine: 'codex', text: 'delegate' })) as { chat: string };
  expect(await run('wait_chat', { chat })).toMatchObject({ status: 'idle', preview: 'All done' });
  await run('wake_up', { chat, after_seconds: 5, message: 'Check' });
  expect(server.runner.chat(chat)?.status).toBe('background');
  await expect(run('wait_chat', { chat, timeout: 1 })).rejects.toThrow(/timeout/i);
  await run('stop_chat', { chat });
  await run('send_message', { chat, text: 'ask' });
  expect(await run('wait_chat', { chat })).toMatchObject({
    status: 'needs',
    items: expect.arrayContaining([expect.objectContaining({ ask: expect.objectContaining({ state: 'pending' }) })]),
  });
  expect(server.runner.chat(chat)?.status).toBe('needs');
  await expect(run('start_chat', { engine: 'codex', text: 'refuse', access: 'full' })).rejects.toThrow();
}, 15000);
