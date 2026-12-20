import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { delimiter, isAbsolute } from 'node:path';
import type { Command, Model } from '@acobot/shared';

// The CLI owns this evolving JSON protocol. Only translate fields this client consumes.
export type Wire = Record<string, any>;
type Reply = (value: Wire) => void;
type Event = (method: string, params: Wire, reply?: Reply, requestId?: string | number) => void;
type Client = ReturnType<typeof appServer>;
export class NonSteerableTurn extends Error {}

export function appServer(
  home: string,
  receive: Event = () => {},
  failed: (error: Error) => void = () => {},
  settings: string[] = [],
) {
  const child = spawn('codex', ['app-server', ...settings.flatMap((s) => ['-c', s])], {
    cwd: home,
    env: { ...process.env, PATH: process.env.PATH?.split(delimiter).filter(isAbsolute).join(delimiter) },
  });
  const waiting = new Map<number, { resolve: Reply; reject: (error: Error) => void }>();
  let closed = false,
    seq = 0;
  child.stderr.resume();
  function close(error?: Error) {
    if (closed) return;
    closed = true;
    for (const pending of waiting.values()) pending.reject(error ?? new Error('Codex stopped.'));
    waiting.clear();
    child.stdin.end();
    const timeout = setTimeout(() => {
      if (child.exitCode === null && !child.signalCode) child.kill();
    }, 3000).unref();
    child.once('exit', () => clearTimeout(timeout));
    if (error) failed(error);
  }
  child.on('error', (err) => close(new Error(`Could not start Codex on this machine: ${err.message}`)));
  child.stdin.on('error', (err) => close(err));
  child.on('close', () => close(new Error('Codex exited. Send another message to resume.')));
  const write = (data: Wire) => {
    if (!closed) child.stdin.write(JSON.stringify(data) + '\n');
  };
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (closed) return;
    try {
      const { id, method, params, result, error } = JSON.parse(line);
      if (method) {
        receive(method, params ?? {}, id == null ? undefined : (result) => write({ id, result }), id);
        return;
      }
      const pending = waiting.get(id);
      waiting.delete(id);
      if (error?.data?.codexErrorInfo?.activeTurnNotSteerable || error?.message === 'no active turn to steer')
        pending?.reject(new NonSteerableTurn(error.message));
      else if (error) pending?.reject(new Error(error.message));
      else pending?.resolve(result ?? {});
    } catch (err) {
      close(err as Error);
    }
  });
  function request(method: string, params: Wire = {}) {
    return new Promise<Wire>((resolve, reject) => {
      if (closed) return reject(new Error('Codex is not running.'));
      const id = ++seq;
      const timer = setTimeout(() => close(new Error(`Codex timed out during ${method}.`)), 30000).unref();
      waiting.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      write({ id, method, params });
    });
  }
  async function initialize() {
    await request('initialize', {
      clientInfo: { name: 'acobot', title: 'acobot', version: '1' },
      capabilities: { experimentalApi: true },
    });
    write({ method: 'initialized' });
  }
  async function list(method: string, params: Wire = {}) {
    const data: Wire[] = [];
    let cursor: string | undefined;
    do {
      const page = await request(method, { ...params, cursor });
      data.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    return data;
  }
  return { request, list, initialize, close };
}

export async function withClient<T>(home: string, run: (client: Client) => Promise<T>) {
  const client = appServer(home, (_method, _params, reply) => reply?.({ decision: 'decline' }));
  try {
    await client.initialize();
    return await run(client);
  } finally {
    client.close();
  }
}

export async function skills(client: Client, home: string) {
  const { data } = await client.request('skills/list', { cwds: [home], forceReload: true });
  const result = new Map<string, Wire>();
  for (const entry of data)
    for (const skill of entry.skills) if (skill.enabled && !result.has(skill.name)) result.set(skill.name, skill);
  return result;
}

const actions: Record<string, string> = {
  compact: 'Summarize earlier messages to free up context',
  plan: 'Switch Plan mode on or off, or start a plan with /plan task',
  review: 'Review uncommitted changes or /review base-branch',
  goal: 'Show or set a goal, or pause, resume or clear it',
  ps: 'List background terminals',
  stop: 'Stop all background terminals',
  subagents: 'Show the agents working in this chat',
  status: 'Show model, settings and context usage',
  fork: 'Continue this conversation in a new chat',
};
export function command(text: string) {
  const match = /^\/(\S+)(?:\s+([\s\S]+))?$/.exec(text);
  if (match && Object.hasOwn(actions, match[1])) return { name: match[1], args: match[2] ?? '' };
}
export function commands(home: string): Promise<Command[]> {
  return withClient(home, async (client) => [
    ...Object.entries(actions).map(([name, description]) => ({ name, description, skill: false })),
    ...[...(await skills(client, home))].map(([name, s]) => ({ name, description: s.description, skill: true })),
  ]);
}

export function models(home: string) {
  return withClient(home, async (client) => {
    const [{ config }, all] = await Promise.all([client.request('config/read'), client.list('model/list')]);
    const preferred = config.model || all.find((m) => m.isDefault)?.model;
    const catalog = new Map<string, Model>();
    // A configured provider can serve a model that isn't in the public picker.
    if (preferred)
      catalog.set(preferred, {
        id: preferred,
        name: preferred,
        group: 'Codex',
        context: 0,
        levels: [],
        defaultLevel: config.model_reasoning_effort,
      });
    for (const m of all) {
      if (m.hidden || !m.model) continue;
      catalog.set(m.model, {
        id: m.model,
        name: m.displayName || m.model,
        group: 'Codex',
        context: 0,
        defaultLevel: (m.model === preferred && config.model_reasoning_effort) || m.defaultReasoningEffort,
        levels: m.supportedReasoningEfforts.map((v: Wire) => v.reasoningEffort),
        speeds:
          config.features?.fast_mode === false || config.model_provider === 'amazon-bedrock'
            ? []
            : (m.serviceTiers ?? []),
      });
    }
    return [...catalog.values()];
  });
}

// Title and memory requests have no chat, history tools, shell, plugins or writable workspace.
export async function codexText(home: string, model: string, instructions: string, text: string) {
  let resolve!: (answer: string) => void, reject!: (error: Error) => void;
  const done = new Promise<string>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  const disabled = [
    'shell_tool',
    'unified_exec',
    'apps',
    'plugins',
    'hooks',
    'remote_plugin',
    'multi_agent',
    'multi_agent_v2',
    'view_image',
    'image_generation',
    'code_mode',
    'code_mode_only',
    'memories',
    'deferred_executor',
    'shell_snapshot',
    'request_permissions_tool',
    'standalone_web_search',
    'goals',
  ];
  const client = appServer(
    home,
    (method, p, reply) => {
      if (reply) return reject(new Error('Unexpected tool request while generating text.'));
      if (method === 'item/completed' && p.item.type === 'agentMessage') answer = p.item.text;
      if (method === 'turn/completed') {
        if (p.turn.status === 'completed' && answer) resolve(answer);
        else reject(new Error(p.turn.error?.message ?? 'Codex returned no text.'));
      }
    },
    reject,
    [
      ...disabled.map((key) => `features.${key}=false`),
      'web_search="disabled"',
      'project_doc_max_bytes=0',
      'skills.include_instructions=false',
      'cloud.skills.enabled=false',
      'tools.experimental_request_user_input.enabled=false',
      'tools.update_plan.enabled=false',
      'default_permissions=":read-only"',
    ],
  );
  let answer = '';
  const timer = setTimeout(() => reject(new Error('Codex text generation timed out.')), 90000).unref();
  const run = async () => {
    await client.initialize();
    const [{ config }, installed] = await Promise.all([client.request('config/read'), skills(client, home)]);
    const mcp_servers = Object.fromEntries(
      Object.keys(config.mcp_servers ?? {}).map((key) => [key, { enabled: false }]),
    );
    const { thread } = await client.request('thread/start', {
      model,
      ephemeral: true,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      developerInstructions: instructions,
      config: { mcp_servers, 'skills.config': [...installed.keys()].map((name) => ({ name, enabled: false })) },
    });
    await client.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text }] });
    return done;
  };
  try {
    return await Promise.race([run(), done]);
  } finally {
    clearTimeout(timer);
    client.close();
  }
}
