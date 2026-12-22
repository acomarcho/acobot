import {
  createSdkMcpServer,
  deleteSession,
  query as sdkQuery,
  type Options,
  type SDKUserMessage,
  type SessionCronSummary,
  type Query,
} from '@anthropic-ai/claude-agent-sdk';
import { imageType } from '@acobot/shared';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Access, Command, Decision, Item, Model, Status } from '@acobot/shared';
import type { ClientMcpTool } from '@opencode/client/mcp';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createClaudeTranslator, contextUsed, wasAborted } from './claude-events.ts';
import { nextAt, type Out } from './translate.ts';
import type { chats } from './schema.ts';

type Row = typeof chats.$inferSelect;
type Form = Extract<Item, { kind: 'form' }>;
type Answers = Record<string, string | string[]>;
type Reply = Decision | Answers | null;
const ASK_TOOLS = ['Bash', 'Edit', 'Write', 'NotebookEdit', 'PowerShell'];
const IDLE_MS = 10 * 60_000;
// How a scheduled wakeup reads in the thread. A one-time one is a cron line for a single minute of the day.
function wakeupLine({ schedule, recurring }: SessionCronSummary) {
  const [minute, hour] = schedule.split(' ');
  if (recurring) return `Wakes up on a repeating schedule (${schedule})`;
  return `Wakes up at ${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
}
// A list you can keep adding to while someone else is reading from it.
function queue<T>() {
  const items: T[] = [];
  let closed = false;
  let wake = () => {};
  return {
    push(item: T) {
      items.push(item);
      wake();
    },
    close() {
      closed = true;
      wake();
    },
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        while (items.length) yield items.shift()!;
        await new Promise<void>((resolve) => (wake = resolve));
      }
    },
  };
}

// Use the same Claude Code on PATH for discovery and execution, rather than the SDK's bundled version.
function query({ prompt, options }: Parameters<typeof sdkQuery>[0]) {
  return sdkQuery({ prompt, options: { ...options, pathToClaudeCodeExecutable: 'claude' } });
}

// Ask Claude itself which models and skills this account can use. No prompt is sent.
export async function discoverClaude(cwd: string) {
  const input = queue<SDKUserMessage>();
  const probe = query({ prompt: input, options: { cwd } });
  try {
    const [account, list, skills] = await Promise.all([
      probe.accountInfo(),
      probe.supportedModels(),
      probe.supportedCommands(),
    ]);
    if (
      account.apiProvider === 'firstParty' &&
      !account.email &&
      ![account.tokenSource, account.apiKeySource].some((source) => source && source !== 'none')
    )
      throw new Error('Claude Code is signed out. Run claude on the server and sign in.');
    const models: Model[] = [];
    for (const m of list) {
      const id = m.resolvedModel || m.value;
      if (models.some((model) => model.id === id)) continue;
      const name =
        list.find((other) => other.value !== 'default' && other.resolvedModel === id)?.displayName ?? m.displayName;
      models.push({ id, name, levels: m.supportedEffortLevels ?? [], context: 1_000_000, group: 'Claude Code' });
    }
    const commands: Command[] = skills
      .filter((s) => !s.builtin && s.name !== 'compact')
      .map(({ name, description }) => ({ name, description, skill: true }));
    return { models, commands };
  } finally {
    input.close();
    probe.close();
  }
}

export async function claudeText(model: string, systemPrompt: string, prompt: string) {
  const result = query({
    prompt,
    options: {
      model,
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      maxTurns: 1,
      thinking: { type: 'disabled' },
      systemPrompt,
    },
  });
  try {
    for await (const msg of result)
      if (msg.type === 'result' && msg.subtype === 'success' && !msg.is_error) return msg.result;
    return '';
  } finally {
    result.close();
  }
}

// The same handlers enforce access between chats on both engines.
function historyTools(tools: ClientMcpTool[], sessionID: string) {
  const server = createSdkMcpServer({ name: 'acobot' });
  for (const t of tools) {
    const schema = z.fromJSONSchema({ type: 'object', ...t.inputSchema });
    if (!(schema instanceof z.ZodObject)) throw new Error('Invalid history tool schema.');
    // Passing just the shape strips unknown fields. A misspelled target would silently select the caller.
    server.instance.registerTool(t.name, { description: t.description, inputSchema: schema.strict() }, async (args) => {
      const result = await t.handler(args, { sessionID });
      return { ...result, content: [...result.content] };
    });
  }
  return server;
}

type Session = {
  input: ReturnType<typeof queue<SDKUserMessage>>;
  running?: Query;
  translator: ReturnType<typeof createClaudeTranslator>;
  busy: boolean;
  // Main agent tool calls that have not returned yet, whether Claude is still writing a reply, whether a call of
  // that reply came back, and whether a /command is waiting for the turn to be cut short or the cut was asked for.
  calls: Set<string>;
  writing: boolean;
  answered: boolean;
  cut?: 'waiting' | 'sent';
  tasks: string[];
  wakeups: SessionCronSummary[];
  asks: Map<string, { form: boolean; canAlways: boolean; resolve: (answer: Reply) => void }>;
  shown?: string;
  idle?: NodeJS.Timeout;
  access: Access;
};

const questions = z.array(
  z.object({
    header: z.string(),
    question: z.string(),
    multiSelect: z.boolean().optional(),
    options: z.array(z.object({ label: z.string(), description: z.string().optional() })),
  }),
);

export function createClaude(
  cwd: string,
  host: {
    emit: (id: string, outs: Out[]) => void;
    status: (id: string, status: Status, pending: string[]) => void;
    saveSession: (id: string, sessionId: string) => void;
    tools: (id: string) => ClientMcpTool[];
    interrupted: (id: string, reason: string, stopped?: boolean) => void;
  },
) {
  const sessions = new Map<string, Session>();
  const exits = new Map<string, Promise<unknown>>();
  function detach(id: string) {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    clearTimeout(s.idle);
    for (const ask of s.asks.values()) ask.resolve(null);
    return s;
  }
  function close(id: string) {
    const s = detach(id);
    s?.input.close();
    s?.running?.close();
  }
  // Save what Claude had written so far in a turn that was cut short.
  function keepLive(id: string, s: Session) {
    host.emit(
      id,
      s.translator
        .live()
        .filter((item) => item.text)
        .map((item) => ({ type: 'item', item, save: true })),
    );
  }
  function sync(id: string, s: Session) {
    if (sessions.get(id) !== s) return;
    const pending = [...s.tasks, ...s.wakeups.map(wakeupLine)];
    const status = s.asks.size ? 'needs' : s.busy ? 'working' : pending.length ? 'background' : 'idle';
    const shown = JSON.stringify([status, pending]);
    if (s.shown === shown) return;
    s.shown = shown;
    clearTimeout(s.idle);
    if (status === 'idle') s.idle = setTimeout(() => close(id), IDLE_MS).unref();
    host.status(id, status, pending);
  }
  async function listen(chat: Row, s: Session, memory: string, instructions: string) {
    const { id, sessionId } = chat;
    const current = () => sessions.get(id) === s;
    const emit = (item: Item) => host.emit(id, [{ type: 'item', item, save: true }]);
    const canUseTool: NonNullable<Options['canUseTool']> = async (
      name,
      input,
      { toolUseID: key, signal, suggestions, suppressAlwaysAllowRule, matchedAskRule },
    ) => {
      const deny = { behavior: 'deny' as const, message: 'The user declined this action.' };
      if (!current() || signal.aborted) return deny;
      const allow = { behavior: 'allow' as const, updatedInput: input };
      const asking = name === 'AskUserQuestion';
      // Its memory files, and the single file chats used before; acobot moves what is written there into the folder.
      const file = typeof input.file_path === 'string' ? resolve(input.file_path) : '';
      const ownMemory =
        (dirname(file) === resolve(memory) && file.endsWith('.md')) || file === resolve(dirname(memory), 'MEMORY.md');
      if (!asking && (s.access === 'full' || (['Edit', 'Write'].includes(name) && ownMemory))) return allow;
      const canAlways =
        !!suggestions?.length && !suppressAlwaysAllowRule && !matchedAskRule && !ASK_TOOLS.includes(name);
      let form: Form | undefined;
      if (asking) {
        const parsed = questions.safeParse(input.questions);
        if (!parsed.success) return deny;
        form = {
          id: randomUUID(),
          at: nextAt(),
          kind: 'form',
          sessionId,
          formId: key,
          state: 'pending',
          fields: parsed.data.map((q) => ({
            key: q.question,
            title: q.header,
            description: q.question,
            options: q.options.map((o) => ({ ...o, value: o.label })),
            multiple: !!q.multiSelect,
            custom: true,
          })),
        };
        emit(form);
      } else host.emit(id, s.translator.ask(key, name, input, sessionId, canAlways));
      const answer = await new Promise<Reply>((resolve) => {
        s.asks.set(key, { form: asking, canAlways, resolve });
        signal.addEventListener('abort', () => resolve(null), { once: true });
        sync(id, s);
      });
      if (!current()) return deny;
      s.asks.delete(key);
      if (form) {
        const values = answer && typeof answer === 'object' && Object.keys(answer).length ? answer : undefined;
        emit({ ...form, state: values ? 'answered' : 'cancelled', answer: values });
        sync(id, s);
        if (!values) return deny;
        const answers = Object.fromEntries(
          Object.entries(values).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v]),
        );
        return { behavior: 'allow', updatedInput: { ...input, answers } };
      }
      const decision = typeof answer === 'string' ? answer : 'expired';
      host.emit(id, s.translator.answered(key, decision));
      sync(id, s);
      if (decision === 'always' && suggestions?.length)
        return {
          ...allow,
          updatedPermissions: suggestions.map((rule) => ({ ...rule, destination: 'session' as const })),
        };
      return decision === 'once' || decision === 'always' ? allow : deny;
    };
    try {
      // A stopped process may still be flushing its transcript.
      await exits.get(id);
      if (!current()) return;
      const running = query({
        prompt: s.input,
        options: {
          cwd,
          model: chat.model,
          effort: (chat.reasoning || undefined) as Options['effort'],
          resume: sessionId.startsWith('new:') ? undefined : sessionId,
          systemPrompt: { type: 'preset', preset: 'claude_code', append: instructions },
          // Route commands and writes through Acobot even if the user's CLI normally allows them.
          settings: {
            permissions: { ask: ASK_TOOLS },
            autoCompactEnabled: true,
          },
          includePartialMessages: true,
          permissionMode: 'default',
          canUseTool,
          mcpServers: { acobot: historyTools(host.tools(id), sessionId) },
          hooks: {
            Stop: [
              {
                hooks: [
                  async (hook) => {
                    if (current() && hook.hook_event_name === 'Stop') {
                      s.wakeups = hook.session_crons ?? [];
                      sync(id, s);
                    }
                    return {};
                  },
                ],
              },
            ],
          },
          spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
            const child = spawn(command, args, { cwd, env, signal, stdio: ['pipe', 'pipe', 'inherit'] });
            if (child.pid) {
              const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
              exits.set(id, gone);
              void gone.then(() => {
                if (exits.get(id) === gone) exits.delete(id);
              });
            }
            return child;
          },
        },
      });
      s.running = running;
      // A result ends one turn. The next turn can start without another user message.
      for await (const msg of running) {
        if (!current()) continue;
        if (msg.type === 'system') {
          if (msg.subtype === 'init') host.saveSession(id, msg.session_id);
          if (msg.subtype === 'background_tasks_changed')
            s.tasks = msg.tasks.filter((t) => !t.ambient).map((t) => t.description);
          if (msg.subtype === 'task_notification' && !msg.ambient && !msg.skip_transcript) s.busy = true;
        }
        if ((msg.type === 'assistant' || msg.type === 'stream_event') && !msg.parent_tool_use_id) s.busy = true;
        if (msg.type === 'stream_event' && !msg.parent_tool_use_id) {
          if (msg.event.type === 'message_start') [s.writing, s.answered] = [true, false];
          if (msg.event.type === 'message_stop') s.writing = false;
        }
        if (msg.type === 'assistant' && !msg.parent_tool_use_id)
          for (const block of msg.message.content) if (block.type === 'tool_use') s.calls.add(block.id);
        if (msg.type === 'user' && !msg.parent_tool_use_id && Array.isArray(msg.message.content))
          for (const block of msg.message.content)
            if (block.type === 'tool_result') {
              s.calls.delete(block.tool_use_id);
              s.answered = true;
            }
        // Claude Code runs a queued /command only after the whole turn, so end the turn once Claude has finished
        // writing a reply and all its calls are back. A reply without calls ends the turn by itself.
        if (s.cut === 'waiting' && s.answered && !s.calls.size && !s.writing) {
          s.cut = 'sent';
          void running.interrupt().catch(() => {});
        }
        if (msg.type === 'result') {
          s.calls.clear();
          [s.writing, s.answered] = [false, false];
          // The turn Acobot cut short: the /command starts next, so stay busy and say nothing.
          if (s.cut === 'sent' && wasAborted(msg)) {
            s.cut = undefined;
            keepLive(id, s);
            s.translator.translate(msg);
            continue;
          }
          s.cut = undefined;
          s.busy = false;
          if (msg.is_error) s.wakeups = s.wakeups.filter((w) => w.recurring);
        }
        const used = contextUsed(msg);
        if (used !== undefined) host.emit(id, [{ type: 'context', used }]);
        // Most models keep 1M tokens in view, some only 200K. Claude Code says which after each turn.
        const tokens = msg.type === 'result' ? msg.modelUsage?.[chat.model]?.contextWindow : undefined;
        if (tokens) host.emit(id, [{ type: 'window', tokens }]);
        host.emit(id, s.translator.translate(msg));
        sync(id, s);
      }
      if (current()) throw new Error('Claude Code stopped unexpectedly.');
    } catch (err) {
      if (current()) {
        close(id);
        host.interrupted(id, 'Claude Code: ' + (err as Error).message);
      }
    }
  }
  return {
    send(chat: Row, text: string, attached: { path: string; name: string }[], memory: string, instructions: string) {
      const pictures = attached.flatMap((file) => {
        const media_type = imageType(file.name) as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | undefined;
        if (!media_type) return [];
        return [
          {
            type: 'image' as const,
            source: { type: 'base64' as const, media_type, data: readFileSync(file.path, 'base64') },
          },
        ];
      });
      const words = attached.length ? [text, 'Attached files:', ...attached.map((f) => f.path)].join('\n') : text;
      const content = pictures.length ? [...pictures, { type: 'text' as const, text: words }] : words;
      let s = sessions.get(chat.id);
      if (s?.busy && text.startsWith('/')) s.cut ??= 'waiting';
      if (!s) {
        s = {
          input: queue(),
          translator: createClaudeTranslator(),
          busy: true,
          calls: new Set(),
          writing: false,
          answered: false,
          tasks: [],
          wakeups: [],
          asks: new Map(),
          access: chat.access,
        };
        sessions.set(chat.id, s);
        void listen(chat, s, memory, instructions);
      }
      s.busy = true;
      sync(chat.id, s);
      s.input.push({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content } });
    },
    answer(id: string, key: string, reply: Decision | Answers) {
      const s = sessions.get(id);
      const ask = s?.asks.get(key);
      if (!s || !ask || (reply === 'always' && !ask.canAlways) || ask.form !== (typeof reply === 'object'))
        return false;
      s.asks.delete(key);
      ask.resolve(reply);
      return true;
    },
    access(id: string, value: Access) {
      const s = sessions.get(id);
      if (s) s.access = value;
    },
    reconfigure(chat: Row) {
      if (chat.status !== 'idle')
        throw new Error('Wait for Claude Code to finish or stop it before changing the model or effort.');
      close(chat.id);
    },
    async stop(id: string) {
      const s = detach(id);
      if (!s) return;
      keepLive(id, s);
      host.interrupted(id, 'Stopped.', true);
      if (s.busy && s.running)
        await Promise.race([
          s.running.interrupt().catch(() => {}),
          new Promise<void>((resolve) => setTimeout(resolve, 2000).unref()),
        ]);
      s.input.close();
      s.running?.close();
    },
    live: (id: string) => sessions.get(id)?.translator.live() ?? [],
    async remove(chat: Row) {
      close(chat.id);
      await exits.get(chat.id);
      if (chat.sessionId.startsWith('new:')) return;
      try {
        await deleteSession(chat.sessionId, { dir: cwd });
      } catch (err) {
        // The SDK reports a transcript that was already removed as a plain Error.
        if (!(err instanceof Error && err.message.startsWith(`Session ${chat.sessionId} not found`))) throw err;
      }
    },
  };
}
