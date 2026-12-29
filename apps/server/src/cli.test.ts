import { fileURLToPath } from 'node:url';
import { expect, test } from 'vite-plus/test';
import { loadItems } from './db.ts';
import { linked } from './fixtures/harness.ts';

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
    const [found, all, last] = await Promise.all([
      cli('threads', 'search', 'Investigate', '--machine', machine),
      cli('threads', 'read', chat),
      cli('threads', 'read', chat, '--limit', '1'),
    ]);
    expect(found).toContainEqual(expect.objectContaining({ chat }));
    expect(all).toMatchObject({ status: 'idle', items: expect.any(Array) });
    expect(last.items).toHaveLength(1);
    expect(await cli('threads', 'rename', chat, 'New title')).toMatchObject({ chat, title: 'New title' });
    expect((await call('send_message', { chat, text: 'Continue working' })).isError).toBeFalsy();
    expect(JSON.stringify(loadItems(work.db, id))).toContain('Continue working');
    await vm.post(vm.remote + '/api/chats/' + id + '/access', { access: 'full' });
    expect((await call('delete_chat', { chat })).isError).toBe(true);
    await Promise.all([
      expect(cli('threads', 'send', chat, 'forbidden')).rejects.toThrow(/access/),
      expect(cli('threads', 'send', chat, 'wrong machine', '--machine', 'unknown')).rejects.toThrow(),
    ]);
    expect(JSON.stringify(loadItems(work.db, id))).not.toContain('forbidden');
    expect((await call('delete_group', { group, machine, deleteChats: true })).isError).toBe(true);
    expect(work.server.runner.chat(id)).toBeDefined();
    const away = await cli('automations', 'create', 'Remote work', '--cron', '0 9 * * *', '--machine', machine);
    expect(vm.server.automations.list()).toEqual([]);
    expect(await cli('automations', 'list', '--machine', machine)).toEqual([away]);
    expect((await call('edit_automation', { machine, id: away.id, on: false })).isError).toBeFalsy();
    expect(work.server.automations.find(away.id)?.on).toBe(false);
    await expect(cli('automations', 'delete', away.id, '--machine', machine, '--access', 'full')).rejects.toThrow(
      /matching access/,
    );
    expect((await call('delete_automation', { machine, id: away.id })).isError).toBeFalsy();
    expect(work.server.automations.list()).toEqual([]);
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
