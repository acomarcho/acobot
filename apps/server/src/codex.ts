import type { ClientMcpTool } from '@opencode/client/mcp';
import { join } from 'node:path';
import { z } from 'zod';
import { imageType, type Decision, type Status, type Tool } from '@acobot/shared';
import { appServer, command, skills, withClient, NonSteerableTurn, type Wire } from './codex-client.ts';
import { events, stamp } from './codex-events.ts';
import type { chats } from './schema.ts';
import type { Out } from './translate.ts';

type Row = typeof chats.$inferSelect;
type Message = {
  chat: Row;
  text: string;
  files: { name: string; path: string }[];
  wake?: { output?: string };
  ack?: (error?: Error) => void;
};
type Host = {
  home: string;
  emit: (id: string, outs: Out[]) => void;
  status: (id: string, status: Status, pending: string[]) => void;
  interrupted: (id: string, text: string, stopped?: boolean) => void;
  tools: (id: string) => ClientMcpTool[];
  update: (id: string, values: Partial<Row>) => void;
  row: (id: string) => Row | undefined;
  instructions: string;
};
function permissions(chat: Row, home: string, config: Wire) {
  if (chat.access === 'full')
    return { approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: 'danger-full-access' };

  // Codex resolves tool and linked-account settings before app and server defaults.
  // Only override approval fields, leaving disabled tools and accounts alone.
  const prompt = { default_tools_approval_mode: 'prompt' };
  const user = { ...prompt, approvals_reviewer: 'user' };
  const tools = (entry: Wire) =>
    Object.fromEntries(Object.keys(entry.tools ?? {}).map((name) => [name, { approval_mode: 'prompt' }]));
  const apps = Object.entries<Wire>(config.apps ?? {}).filter(([name]) => name !== '_default');
  return {
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    permissions: 'acobot-ask',
    config: {
      // A plain read-only sandbox can be bypassed by saved prefix rules. Codex
      // must retain the sandbox when a protected file is excluded from reads.
      'permissions.acobot-ask': {
        filesystem: { ':root': 'read', [join(process.env.CODEX_HOME || join(home, '.codex'), 'auth.json')]: 'none' },
        network: { enabled: false },
      },
      'features.request_permissions_tool': true,
      'features.exec_permission_approvals': false,
      'features.tool_call_mcp_elicitation': true,
      apps: {
        _default: user,
        ...Object.fromEntries(
          apps.map(([name, app]) => [
            name,
            {
              ...user,
              tools: tools(app),
              links: Object.fromEntries(Object.keys(app.links ?? {}).map((link) => [link, user])),
            },
          ]),
        ),
      },
      mcp_servers: Object.fromEntries(
        Object.entries<Wire>(config.mcp_servers ?? {}).map(([name, server]) => [
          name,
          { ...prompt, tools: tools(server) },
        ]),
      ),
    },
  };
}
const wakeTool = {
  name: 'wake_up',
  description:
    'Resume this same chat once after a delay, even after your reply. Use create_automation for scheduled new chats.',
  inputSchema: {
    type: 'object',
    properties: { after_seconds: { type: 'integer' }, message: { type: 'string' } },
    required: ['after_seconds', 'message'],
  },
};

// A turn can finish before its terminals, workers and timers. One process belongs to the
// chat until it really is idle; each later process resumes the same saved native thread.
export function createCodex(host: Host) {
  const sessions = new Map<string, ReturnType<typeof open>>();
  function open(initial: Row) {
    const { id, access } = initial;
    const tools = host.tools(id);
    const log = events((outs) => host.emit(id, outs));
    const queue: Message[] = [];
    const jobs = new Map<
      string,
      { card: Tool; cancel: () => Promise<boolean>; background: boolean; cancelled: boolean }
    >();
    const children = new Map<string, { card: Tool; turn?: string; report?: string }>();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    let reportTimer: ReturnType<typeof setTimeout> | undefined;
    let threadId = initial.sessionId.startsWith('new:') ? '' : initial.sessionId;
    let saved = !!threadId;
    let latestTurn = 0;
    let configuredModel = '',
      configuredEffort: string | undefined;
    let goal: Wire | undefined;
    let active = '',
      exclusiveTurn = false,
      busy = false,
      closed = false,
      stopping = false;
    let idle: ReturnType<typeof setTimeout> | undefined;
    let plan = initial.plan;
    let turnSettings = initial;
    const client = appServer(host.home, receive, fail, access === 'ask' ? ['features.hooks=false'] : []);
    const { request } = client;
    const ready = start();
    async function start() {
      await client.initialize();
      const { config } = await request('config/read', { cwd: host.home });
      configuredModel = config.model;
      configuredEffort = config.model_reasoning_effort;
      const options = {
        // The process already starts in home. Passing cwd explicitly can make
        // Codex permanently trust this directory when Full access is selected.
        ...permissions(initial, host.home, config),
        developerInstructions: [
          initial.brief,
          host.instructions,
          access === 'ask' &&
            'Use request_permissions for the smallest directory or network access needed this turn. The shell stays sandboxed.',
        ]
          .filter(Boolean)
          .join('\n\n'),
      };
      const dynamicTools = [
        {
          type: 'namespace',
          name: 'acobot',
          description: 'Manage acobot chats, machines and schedules',
          tools: [...tools, wakeTool].map((t) => ({
            type: 'function',
            name: t.name,
            description: t.description,
            inputSchema: { type: 'object', ...t.inputSchema },
          })),
        },
      ];
      const opened = threadId
        ? await request('thread/resume', { ...options, threadId, excludeTurns: true })
        : await request('thread/start', { ...options, model: initial.model, ephemeral: false, dynamicTools });
      if (closed) return;
      if (
        !opened.thread.id ||
        (threadId && opened.thread.id !== threadId) ||
        opened.cwd !== host.home ||
        opened.thread.ephemeral !== false ||
        opened.approvalsReviewer !== 'user' ||
        opened.approvalPolicy !== options.approvalPolicy ||
        opened.sandbox?.type !== (access === 'ask' ? 'readOnly' : 'dangerFullAccess') ||
        (access === 'ask' &&
          (opened.sandbox.networkAccess || opened.activePermissionProfile?.id !== options.permissions))
      )
        throw new Error('Codex could not open this conversation with the requested access.');
      threadId = opened.thread.id;
    }
    function saveThread() {
      // Empty threads have no native transcript yet (e.g. a new chat with just /plan).
      if (!threadId || saved || closed) return;
      saved = true;
      host.update(id, { sessionId: threadId });
    }
    function close(error = new Error('Codex stopped.')) {
      if (closed) return;
      closed = true;
      for (const message of queue.splice(0)) message.ack?.(error);
      clearTimeout(idle);
      clearTimeout(reportTimer);
      for (const timer of timers) clearTimeout(timer);
      sessions.delete(id);
      client.close();
    }
    function fail(err: Error) {
      if (closed || stopping) return;
      log.flush();
      close(err);
      host.interrupted(id, `Codex: ${err.message}`);
    }
    function sync() {
      if (closed || stopping) return;
      clearTimeout(idle);
      const pending = goal?.status === 'active' ? [`Goal: ${goal.objective}`] : [];
      const status = log.asks.size
        ? 'needs'
        : active || exclusiveTurn || busy || queue.length
          ? 'working'
          : jobs.size || pending.length || reportTimer
            ? 'background'
            : 'idle';
      host.status(id, status, pending);
      if (status === 'idle') idle = setTimeout(close, 120000).unref();
    }
    function wake(output?: string) {
      const chat = host.row(id);
      if (closed || stopping || !chat || chat.access !== access) return;
      queue.push({ chat, text: '', files: [], wake: { output } });
      void drain();
    }
    // Codex queues worker reports just after the child finishes. An empty input
    // drains that inbox. Sending a toolOutput instead defers it to the next turn.
    function workerFinished() {
      reportTimer ??= setTimeout(() => {
        reportTimer = undefined;
        wake();
      }, 250).unref();
    }
    function job(card: Tool, sessionID: string, cancel: () => Promise<boolean>) {
      card.job = { id: card.id, started: card.at, sessionID, status: 'running' };
      jobs.set(card.id, { card, cancel, background: false, cancelled: false });
      log.save(card);
    }
    function settle(card: Tool, state: 'completed' | 'error' | 'cancelled', output: string) {
      if (!jobs.delete(card.id)) return;
      card.state = state === 'completed' ? 'done' : 'failed';
      card.output = output.slice(-64000);
      card.job!.status = state;
      log.save(card);
    }
    function schedule(args: Wire) {
      const { after_seconds: seconds, message } = args;
      if (
        !Number.isSafeInteger(seconds) ||
        seconds < 1 ||
        seconds > 2147483 ||
        typeof message !== 'string' ||
        !message.trim()
      )
        throw new Error('Provide a message and a delay of 1 to 2147483 seconds.');
      const card: Tool = {
        ...stamp(),
        kind: 'tool',
        name: 'Wake up',
        detail: `In ${seconds}s: ${message}`,
        output: '',
        state: 'running',
      };
      const timer = setTimeout(() => {
        timers.delete(timer);
        settle(card, 'completed', message);
        wake(message);
      }, seconds * 1000).unref();
      timers.add(timer);
      job(card, threadId, async () => {
        clearTimeout(timer);
        timers.delete(timer);
        settle(card, 'cancelled', 'Cancelled');
        return true;
      });
      return `Scheduled: ${card.detail}`;
    }
    async function call(p: Wire, reply: (value: Wire) => void) {
      try {
        if (p.namespace !== 'acobot' || host.row(id)?.access !== access)
          throw new Error('Unknown tool or access changed.');
        const tool = tools.find((t) => t.name === p.tool);
        let text: string;
        if (p.tool === wakeTool.name) text = schedule(p.arguments);
        else if (tool) {
          const schema = z.fromJSONSchema({ type: 'object', ...tool.inputSchema, additionalProperties: false });
          const args = schema.parse(p.arguments) as Wire;
          const result = await tool.handler(args, { sessionID: threadId });
          text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
        } else throw new Error('Unknown acobot tool.');
        reply({ success: true, contentItems: [{ type: 'inputText', text }] });
      } catch (err) {
        reply({ success: false, contentItems: [{ type: 'inputText', text: (err as Error).message }] });
      }
      sync();
    }
    function worker(child: string, label: string, parent?: string) {
      if (child === threadId) return;
      const old = children.get(child);
      if (old && jobs.has(old.card.id)) return;
      const card: Tool = {
        ...stamp(),
        parent,
        kind: 'tool',
        name: 'subagent',
        state: 'running',
        detail: label || 'Codex subagent',
        output: '',
      };
      const entry: { card: Tool; turn?: string; report?: string } = { card };
      children.set(child, entry);
      job(card, child, async () => {
        if (!entry.turn) return false;
        await request('turn/interrupt', { threadId: child, turnId: entry.turn });
        return true;
      });
    }
    function onItem(owner: string, raw: Wire, finished: boolean) {
      const child = children.get(owner);
      if (raw.type === 'subAgentActivity') {
        if (!finished && raw.kind === 'started') worker(raw.agentThreadId, raw.agentPath, child?.card.id);
        return;
      }
      if (raw.type === 'agentMessage' && child && finished) child.report = raw.text;
      if (raw.type === 'collabAgentToolCall' && raw.tool === 'spawnAgent' && raw.status !== 'failed') {
        for (const sub of raw.receiverThreadIds ?? []) if (!children.has(sub)) worker(sub, raw.prompt, child?.card.id);
        return;
      }
      const key = `${owner}:${raw.id}`;
      const card = log.item(key, raw, finished, child?.card.id);
      if (!card) return;
      if (finished) {
        const task = jobs.get(card.id);
        jobs.delete(card.id);
        if (task?.cancelled) {
          card.job!.status = 'cancelled';
          card.state = 'failed';
          log.save(card);
        } else if (task?.background && !child && !stopping)
          wake(`${card.name} ${card.state}: ${card.detail}\n${card.output.slice(-4000)}`);
      } else if (raw.type === 'commandExecution' && raw.processId != null) {
        job(card, owner, async () => {
          const { terminated } = await request('thread/backgroundTerminals/terminate', {
            threadId: owner,
            processId: raw.processId,
          });
          return terminated;
        });
      }
    }
    function updateGoal(value?: Wire, explicit = false) {
      // The same change can arrive in both the response and a notification.
      if (value && (explicit || goal?.status !== value.status || goal?.objective !== value.objective))
        log.note(`Goal ${value.status}: ${value.objective}`);
      goal = value;
    }
    function receive(method: string, p: Wire, reply?: (data: Wire) => void, nativeId?: string | number) {
      if (closed || stopping) return;
      const owner = p.threadId ?? p.thread?.id ?? threadId;
      if (method === 'thread/started' && p.thread?.source?.subAgent?.thread_spawn) {
        const source = p.thread.source.subAgent.thread_spawn;
        worker(owner, p.thread.agentNickname, children.get(source.parent_thread_id)?.card.id);
      }
      const child = children.get(owner);
      if (threadId && owner !== threadId && !child) {
        reply?.({ decision: 'decline' });
        return;
      }
      if (reply) {
        if (method === 'item/tool/call') return void call(p, reply);
        log.request(method, p, reply, nativeId!);
      } else if (method === 'serverRequest/resolved') {
        log.expire(owner, { requestId: p.requestId });
      } else if (method === 'turn/started') {
        if (child) {
          if (!jobs.has(child.card.id)) worker(owner, child.card.detail, child.card.parent);
          children.get(owner)!.turn = p.turn.id;
        } else {
          latestTurn++;
          active = p.turn.id;
          saveThread();
        }
      } else if (method === 'turn/completed') {
        log.expire(owner, { turn: p.turn.id });
        if (child?.turn && child.turn !== p.turn.id) return;
        for (const raw of p.turn.items ?? []) if (raw.status !== 'inProgress') onItem(owner, raw, true);
        const { status, error } = p.turn;
        if (child) {
          const task = jobs.get(child.card.id);
          if (!task) return;
          settle(
            child.card,
            status === 'completed' ? 'completed' : status === 'interrupted' ? 'cancelled' : 'error',
            child.report ?? error?.message ?? status,
          );
          if (task.background && !task.cancelled && !child.card.parent && status !== 'interrupted') workerFinished();
        } else {
          latestTurn++;
          active = '';
          exclusiveTurn = false;
          for (const task of jobs.values()) task.background = true;
          if (status === 'failed') log.note(error?.message ?? 'Codex failed.', 'error');
          if (status === 'interrupted') log.note('Interrupted.');
          void drain();
        }
      } else if (method === 'item/started' || method === 'item/completed') {
        onItem(owner, p.item, method === 'item/completed');
      } else if (method === 'item/agentMessage/delta') {
        log.delta(`${owner}:${p.itemId}`, p.delta, child?.card.id);
        return;
      } else if (method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta') {
        const card = log.live.get(`${owner}:${p.itemId}`);
        if (card?.kind === 'tool') {
          card.output = (card.output + p.delta).slice(-64000);
          card.progress = card.output.trim().split('\n').at(-1)?.slice(-200);
          // Every piece sends the card again, so send only the end. The card itself keeps it all for approvals and saving.
          host.emit(id, [{ type: 'item', item: { ...card, output: card.output.slice(-1024) }, save: false }]);
        }
        return;
      } else if (method === 'thread/tokenUsage/updated' && !child) {
        host.update(id, {
          contextUsed: p.tokenUsage.last.totalTokens,
          contextWindow: p.tokenUsage.modelContextWindow ?? null,
        });
        return;
      } else if (method === 'turn/plan/updated' && !child) {
        log.save({
          ...stamp(),
          kind: 'tool',
          name: 'Plan',
          detail: p.explanation || 'Plan updated',
          state: 'done',
          output: p.plan.map((v: Wire) => `${v.status}: ${v.step}`).join('\n'),
        });
      } else if (method === 'thread/goal/updated' && !child) updateGoal(p.goal);
      else if (method === 'thread/goal/cleared' && !child) updateGoal();
      else if (method === 'error' && p.willRetry) log.note(`Retrying: ${p.error.message}`);
      else return;
      sync();
    }
    async function dispatch(message: Message) {
      const { chat, files, wake } = message;
      const effort = chat.reasoning || (configuredModel === chat.model && configuredEffort) || null;
      const settings = { model: chat.model, reasoning_effort: effort, developer_instructions: null };
      const options = {
        threadId,
        model: chat.model,
        effort,
        serviceTier: chat.speed || null,
        collaborationMode: { mode: plan ? 'plan' : 'default', settings },
      };
      let { text } = message;
      const cmd = command(text);
      if (cmd) {
        const { name, args } = cmd;
        if ((files.length && !(name === 'plan' && args)) || (args && !['review', 'plan', 'goal'].includes(name)))
          throw new Error(`/${name} does not take these attachments or arguments.`);
        if (['compact', 'review'].includes(name) || (name === 'goal' && args && !['pause', 'clear'].includes(args))) {
          await request('thread/settings/update', options);
          if (!active) turnSettings = chat;
          if (stopping || closed) throw new Error('Codex stopped.');
        }
        switch (name) {
          case 'status':
            return log.note(
              `${chat.model} · ${chat.reasoning || 'Default'} · ${chat.speed || 'Standard'} · ${chat.access === 'ask' ? 'Ask first' : 'Full access'}\nContext: ${chat.contextUsed ?? 0} / ${chat.contextWindow ?? 'unknown'}`,
            );
          case 'subagents':
            return log.note(
              [...children.values()].map(({ card }) => `${card.detail}: ${card.state}`).join('\n') || 'No subagents.',
            );
          case 'ps':
            return log.note(
              (await client.list('thread/backgroundTerminals/list', { threadId })).map((t) => t.command).join('\n') ||
                'No background terminals.',
            );
          case 'stop':
            for (const task of jobs.values())
              if (task.card.name === 'shell' && task.card.job?.sessionID === threadId) task.cancelled = true;
            await request('thread/backgroundTerminals/clean', { threadId });
            return log.note('Stopped background terminals.');
          case 'goal': {
            if (!args)
              return updateGoal(
                (await request('thread/goal/get', { threadId })).goal ?? { status: 'not set', objective: '' },
                true,
              );
            if (args === 'clear') {
              await request('thread/goal/clear', { threadId });
              updateGoal();
              return log.note('Goal cleared.');
            }
            const change =
              args === 'pause'
                ? { status: 'paused' }
                : args === 'resume'
                  ? { status: 'active' }
                  : { objective: args, status: 'active' };
            const result = await request('thread/goal/set', { threadId, ...change });
            if (result.goal) updateGoal(result.goal);
            return;
          }
          case 'compact':
          case 'review':
            // Both commands start a turn that cannot accept steering. Its start
            // notification can arrive after the request has already returned.
            exclusiveTurn = true;
            try {
              if (name === 'compact') await request('thread/compact/start', { threadId });
              else
                await request('review/start', {
                  threadId,
                  delivery: 'inline',
                  target: args ? { type: 'baseBranch', branch: args } : { type: 'uncommittedChanges' },
                });
            } catch (error) {
              exclusiveTurn = false;
              throw error;
            }
            return;
          case 'plan':
            plan = args ? true : !plan;
            options.collaborationMode.mode = plan ? 'plan' : 'default';
            host.update(id, { plan });
            log.note(`Plan mode ${plan ? 'on' : 'off'}.`);
            if (!args) return;
            text = args;
            break;
          case 'fork':
            throw new Error('Use /fork in an existing Codex conversation.');
        }
      }
      const input: Wire[] = [];
      if (!wake) {
        for (const file of files) {
          if (imageType(file.name)) input.push({ type: 'localImage', path: file.path });
          text += `\nUploaded file: ${file.path}`;
        }
        input.push({ type: 'text', text });
        const mentions = [...text.matchAll(/(?:^|\s)[/$]([\w.-]+)(?=\s|$)/g)];
        if (mentions.length) {
          const available = await skills(client, host.home);
          for (const name of new Set(mentions.map((m) => m[1]))) {
            const skill = available.get(name);
            if (skill) input.push({ type: 'skill', name, path: skill.path });
          }
        }
      }
      if (closed || stopping) throw new Error('Codex stopped.');
      if (active && !wake) {
        try {
          await request('turn/steer', { threadId, expectedTurnId: active, input });
          return;
        } catch (err) {
          if (active || !(err instanceof NonSteerableTurn)) throw err;
        }
      }
      const before = latestTurn;
      turnSettings = chat;
      const { turn } = await request('turn/start', {
        ...options,
        input,
        ...(wake && {
          turnTrigger: 'acobot.background',
          toolOutput: wake.output ? { name: 'completion', namespace: 'acobot', output: wake.output } : undefined,
        }),
      });
      saveThread();
      // The reply can precede turn/started or arrive after both notifications.
      if (latestTurn === before) active = turn.id;
    }
    async function drain() {
      if (busy || closed || stopping || !queue.length) return;
      busy = true;
      sync();
      try {
        await ready;
        while (queue.length && !exclusiveTurn && !closed && !stopping) {
          // Steering may skip a pending wake, but never another user command.
          const index = active ? queue.findIndex((m) => !m.wake) : 0;
          if (index < 0) break;
          if (active) {
            const { text, chat } = queue[index];
            const cmd = command(text);
            // turn/steer only accepts input. A different model, effort or tier
            // needs its own turn, just like a change of collaboration mode.
            const changed =
              chat.model !== turnSettings.model ||
              chat.reasoning !== turnSettings.reasoning ||
              chat.speed !== turnSettings.speed;
            if (cmd ? ['compact', 'review', 'plan'].includes(cmd.name) : changed) break;
          }
          const [message] = queue.splice(index, 1);
          try {
            await dispatch(message);
            message.ack?.();
          } catch (err) {
            // A compaction or a turn awaiting its final notification rejected
            // the input. Keep its place until turn/completed unlocks the queue.
            if (err instanceof NonSteerableTurn && active && !closed && !stopping) {
              exclusiveTurn = true;
              queue.splice(index, 0, message);
              break;
            }
            if (!closed && !stopping) log.note((err as Error).message, 'error');
            message.ack?.(err as Error);
          }
        }
      } catch (err) {
        fail(err as Error);
      } finally {
        busy = false;
        sync();
      }
    }
    async function stop() {
      if (stopping) return;
      stopping = true;
      for (const ask of log.asks.values()) ask.expire();
      log.asks.clear();
      const pending = [];
      if (goal?.status === 'active') pending.push(request('thread/goal/set', { threadId, status: 'paused' }));
      if (active) pending.push(request('turn/interrupt', { threadId, turnId: active }));
      for (const { cancel } of jobs.values()) pending.push(cancel());
      await Promise.allSettled(pending);
      log.flush();
      close();
      host.interrupted(id, 'Stopped.', true);
    }
    return {
      close,
      stop,
      schedule(args: Wire) {
        if (stopping || closed || !threadId) throw new Error('Wait for Codex to start.');
        const result = schedule(args);
        sync();
        return result;
      },
      get stopping() {
        return stopping;
      },
      log,
      send(message: Message) {
        return new Promise<void>((resolve, reject) => {
          queue.push({ ...message, ack: (err) => (err ? reject(err) : resolve()) });
          void drain();
        });
      },
      answer(key: string, value: Decision | Record<string, string | string[]>) {
        if (stopping || closed) return false;
        const ok = log.answer(key, value);
        sync();
        return ok;
      },
      async cancel(key: string) {
        const task = jobs.get(key);
        if (!task || task.cancelled) return false;
        task.cancelled = true;
        let ok = false;
        try {
          ok = await task.cancel();
          return ok;
        } finally {
          task.cancelled = ok;
          sync();
        }
      },
    };
  }
  return {
    send(message: Message) {
      const { chat } = message;
      let session = sessions.get(chat.id);
      if (!session) {
        session = open(chat);
        sessions.set(chat.id, session);
      }
      return session.send(message);
    },
    live: (id: string) => [...(sessions.get(id)?.log.live.values() ?? [])].filter((i) => i.kind === 'message'),
    answer: (id: string, key: string, value: Decision | Record<string, string | string[]>) =>
      sessions.get(id)?.answer(key, value) ?? false,
    cancel: (id: string, key: string) => sessions.get(id)?.cancel(key) ?? false,
    schedule(id: string, args: Wire) {
      const session = sessions.get(id);
      if (!session) throw new Error('A live Codex session is required.');
      return session.schedule(args);
    },
    stop: (id: string) => sessions.get(id)?.stop(),
    stopping: (id: string) => sessions.get(id)?.stopping,
    reset(id: string) {
      sessions.get(id)?.close();
    },
    close() {
      for (const session of sessions.values()) session.close();
    },
    async remove(chat: Row) {
      await sessions.get(chat.id)?.stop();
      if (!chat.sessionId.startsWith('new:'))
        await withClient(host.home, (c) => c.request('thread/delete', { threadId: chat.sessionId }));
    },
    async fork(chat: Row) {
      const { thread } = await withClient(host.home, async (c) => {
        const { config } = await c.request('config/read', { cwd: host.home });
        return c.request('thread/fork', { threadId: chat.sessionId, ...permissions(chat, host.home, config) });
      });
      return thread.id as string;
    },
  };
}
