import { ENGINES, type Access, type Chat, type Machine, type Models } from '@acobot/shared';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { groupTools } from './groups.ts';

const text = z.string().trim().min(1);
const machine = text.optional().describe('Paired machine UUID or SSH alias. Omit for local.');
const chat = text.describe('Chat ID or machine:chat address.');
const engine = z.enum(Object.keys(ENGINES)).optional();
const selection = {
  engine,
  model: text.optional(),
  reasoning: text.optional(),
  speed: text.optional(),
  botId: text.optional(),
};
const schedule = {
  name: text,
  text,
  time: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .describe('HH:MM in local time'),
  days: z.array(z.int().min(0).max(6)).min(1).describe('Monday 0 through Sunday 6'),
  on: z.boolean(),
};
const id = z.uuid();
const thread = { machine, chat };

export function commands(base: string, access: Access, admin: boolean) {
  async function request<T>(
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    method = body ? 'POST' : 'GET',
  ): Promise<T> {
    const response = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-acobot-access': access },
      body: JSON.stringify(body),
      signal: AbortSignal.any([AbortSignal.timeout(60000), ...(signal ? [signal] : [])]),
      redirect: 'error',
    }).catch((err) => {
      if (err.cause?.code === 'ECONNREFUSED')
        throw new Error('Cannot reach acobot at ' + base + '. Check acobot status.');
      throw err;
    });
    const data = (await response.json()) as { error?: string };
    if (!response.ok || data?.error) throw new Error(data?.error || 'Request failed (' + response.status + ').');
    return data as T;
  }

  // Resolve once per operation, including a wait. Never fall back to local on a bad address.
  async function target(args: { machine?: string; chat?: string; chats?: string[] }, signal?: AbortSignal) {
    const addresses = args.chats ?? (args.chat ? [args.chat] : []);
    const owner = addresses.find((a) => a.includes(':'))?.split(':')[0];
    const wanted = args.machine ?? owner;
    const peers = wanted ? await request<Machine[]>('/api/machines', undefined, signal) : [];
    const peer = peers.find((m) => m.id === wanted || m.host === wanted);
    if (wanted !== undefined && !peer) throw new Error('Machine not linked.');
    const prefix = peer ? peer.id + ':' : '';
    const address = (value: string) => prefix + value;
    function local(value: string) {
      if (!value.includes(':')) return value;
      const [host, key, ...extra] = value.split(':');
      if (!peer || (host !== peer.id && host !== peer.host) || !key || extra.length)
        throw new Error('Chats and machine must match.');
      return key;
    }
    const root = (peer ? '/api/remote/' + peer.id : '') + '/api/';
    const call = <T>(path: string, body?: unknown) => request<T>(root + path, body, signal);
    const key = args.chat ? local(args.chat) : '';
    const path = 'threads/' + (key ? id.parse(key) : '');
    const describe = (row: Chat) => ({ ...row, chat: address(row.id) });
    return { call, path, describe, address, local, peer };
  }

  type Target = Awaited<ReturnType<typeof target>>;
  function tool<S extends z.ZodRawShape>(
    name: string,
    usage: string,
    description: string,
    shape: S,
    run: (input: z.infer<z.ZodObject<S>>, t: Target, signal?: AbortSignal) => Promise<unknown>,
  ) {
    const schema = z.strictObject(shape);
    return {
      name,
      usage,
      description,
      schema,
      async execute(input: unknown, signal?: AbortSignal) {
        const args = schema.parse(input);
        if (name === 'wait_chat') {
          const ms = Number('timeout' in args ? args.timeout : 30) * 1000;
          const deadline = AbortSignal.timeout(ms);
          signal = signal ? AbortSignal.any([deadline, signal]) : deadline;
        }
        return run(args, await target(args as { machine?: string }, signal), signal);
      },
    };
  }
  const usage = {
    list_groups: 'groups list',
    create_group: 'groups create name',
    rename_group: 'groups rename group name',
    move_chat: 'groups move group chats',
    remove_chat_from_group: 'groups remove chats',
    delete_group: 'groups delete group',
  };
  const groups = Object.entries(groupTools).map(([name, schema]) => {
    const shape = { ...schema.shape, machine, ...('chats' in schema.shape ? { chats: z.array(chat).min(1) } : {}) };
    return tool(
      name,
      usage[name as keyof typeof usage],
      schema.description!,
      shape,
      ({ chats, ...args }, { call, address, local }) =>
        call('groups/' + name, {
          ...args,
          machine: undefined,
          access,
          chats: Array.isArray(chats) ? chats.map((value) => address(local(value))) : undefined,
        }),
    );
  });
  return [
    tool('list_chats', 'threads list', 'List chats, newest first.', { machine }, async (_, { call, describe }) =>
      (await call<Chat[]>('chats')).map(describe),
    ),
    tool(
      'start_chat',
      'threads create text',
      'Start a chat. Defaults to the machine’s selected engine and model.',
      { machine, text, ...selection, group: text.optional() },
      async (args, { call, describe }) => describe(await call<Chat>('threads', { ...args, access })),
    ),
    tool(
      'send_message',
      'threads send chat text',
      'Continue a chat. Use wait_chat for the result.',
      { ...thread, text },
      async ({ text }, { call, path, address }) => {
        const result = await call<{ ok?: boolean; fork?: string }>(path + '/messages', { text });
        return result.fork ? { fork: address(result.fork) } : result;
      },
    ),
    tool(
      'read_chat',
      'threads read chat',
      'Read recent messages, live progress and pending questions. Use around with a search item ID.',
      {
        ...thread,
        around: text.optional(),
        before: z.int().nonnegative().optional(),
        limit: z.int().positive().optional(),
      },
      async ({ around, before, limit }, { call, path, describe }) => {
        if (before !== undefined && (around || limit)) throw new Error('Use before separately from around and limit.');
        const query = new URLSearchParams();
        if (around) query.set('around', around);
        if (limit) query.set('limit', String(limit));
        if (before !== undefined) query.set('before', String(before));
        return describe(await call<Chat>(path + '?' + query));
      },
    ),
    tool(
      'search_chats',
      'threads search query',
      'Search messages and tool output. Returns the best hit per chat.',
      { machine, query: text, limit: z.int().positive().optional() },
      async ({ query, limit }, { call, address }) =>
        (await call<{ chat: string }[]>('history?query=' + encodeURIComponent(query) + '&limit=' + (limit ?? 10))).map(
          (hit) => ({ ...hit, chat: address(hit.chat) }),
        ),
    ),
    tool(
      'wait_chat',
      'threads wait chat',
      'Wait for idle or a question and return the latest messages. Timeout in seconds (default 30).',
      { ...thread, timeout: z.int().min(1).max(3600).optional() },
      async (_, { call, path, describe }, signal) => {
        for (;;) {
          const row = await call<Chat>(path + '?status=1');
          if (row.status === 'idle' || row.status === 'needs') {
            const snapshot = await call<Chat>(path);
            if (snapshot.status === 'idle' || snapshot.status === 'needs') return describe(snapshot);
          }
          await delay(500, undefined, { signal }).catch(() => signal?.throwIfAborted());
        }
      },
    ),
    tool(
      'wake_up',
      'threads wake chat message',
      'Schedule a one-time wake in a live Codex chat. Delay in seconds.',
      { ...thread, message: text, after_seconds: z.int().min(1).max(2147483) },
      ({ after_seconds, message }, { call, path }) => call(path + '/wake', { after_seconds, message }),
    ),
    tool(
      'rename_chat',
      'threads rename chat title',
      'Change a chat title.',
      { ...thread, title: text },
      async ({ title }, { call, path, describe }) => describe(await call<Chat>(path + '/rename', { title })),
    ),
    tool('stop_chat', 'threads stop chat', 'Stop active work.', thread, (_, { call, path }) =>
      call(path + '/stop', {}),
    ),
    tool('delete_chat', 'threads delete chat', 'Stop and permanently delete a chat.', thread, (_, { call, path }) =>
      call(path + '/delete', {}),
    ),
    tool(
      'list_models',
      'models list',
      'List available models, reasoning levels, speeds and the default.',
      { machine, engine },
      ({ engine }, { call }) => call('models?engine=' + (engine ?? 'default')),
    ),
    tool('list_bots', 'bots list', 'List bots available for new chats.', { machine }, async (_, { call }) =>
      (await call<{ id: string; name: string }[]>('bots')).map(({ id, name }) => ({ id, name })),
    ),
    ...groups,
    tool('list_automations', 'automations list', 'List local schedules.', {}, (_, { call }) => call('automations')),
    tool(
      'create_automation',
      'automations create text',
      'Schedule a local recurring chat.',
      { ...schedule, name: text.optional(), on: z.boolean().optional(), ...selection },
      async (args, { call }) => {
        const catalog = await call<Models & { engine?: string }>('models?engine=' + (args.engine ?? 'default'));
        return call('automations', {
          botId: 'acobot',
          model: catalog.default,
          engine: catalog.engine,
          reasoning: '',
          on: true,
          ...args,
          access,
        });
      },
    ),
    tool(
      'edit_automation',
      'automations edit id',
      'Update supplied fields of a local schedule.',
      { id, ...z.object(schedule).partial().shape },
      ({ id, ...fields }, _, signal) => request('/api/automations/' + id, fields, signal, 'PATCH'),
    ),
    tool(
      'delete_automation',
      'automations delete id',
      'Delete a local schedule, keeping its chats.',
      { id },
      ({ id }, _, signal) => request('/api/automations/' + id, undefined, signal, 'DELETE'),
    ),
    tool('list_machines', 'machines list', 'List directly paired machines.', {}, (_, { call }) => call('machines')),
    tool('machine_status', 'machines status', 'Check connectivity to each direct pair.', {}, (_, { call }) =>
      call('machines/status'),
    ),
    ...(admin
      ? [
          tool(
            'pair_machine',
            'machines pair',
            'Pair an SSH host. Supply back for the return alias.',
            { ssh: text, back: text.optional(), port: z.int().positive().max(65535).optional() },
            ({ ssh, back, port }, { call }) => call('machines/pair', { host: ssh, back, port }),
          ),
          tool(
            'disconnect_machine',
            'machines disconnect machine',
            'Disconnect a direct pair.',
            { machine: text },
            (_, { peer }) => request('/api/machines/' + peer!.id + '/disconnect', {}),
          ),
        ]
      : []),
  ];
}
export type Command = ReturnType<typeof commands>[number];
