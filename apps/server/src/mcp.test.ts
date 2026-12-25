import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vite-plus/test';
import { MODEL, fakeOpencode, closers, boot, linked, until } from './fixtures/harness.ts';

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
  // A wait asks every half second, so none in a longer time means it ended. One may still be under way at first.
  let before: number;
  let tries = 0;
  do {
    before = polls();
    await new Promise((r) => setTimeout(r, 700));
  } while (polls() !== before && ++tries < 4);
  expect(polls()).toBe(before);
  statuses.mockRestore();
});
