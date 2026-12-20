import { randomUUID } from 'node:crypto';
import type { Decision, Field, Item, Tool } from '@acobot/shared';
import { nextAt, type Out } from './translate.ts';
import type { Wire } from './codex-client.ts';

type Answers = Record<string, string | string[]>;
type Reply = (result: Wire) => void;
const pretty = (value: unknown) => JSON.stringify(value, null, 2) ?? '';
export function stamp() {
  return { id: randomUUID(), at: nextAt() };
}

function describe(raw: Wire): [string, string, string?] | undefined {
  switch (raw.type) {
    case 'commandExecution':
      return ['shell', raw.command, raw.aggregatedOutput];
    case 'fileChange':
      return ['patch', raw.changes.map((c: Wire) => c.path).join(', '), JSON.stringify(raw.changes, null, 2)];
    case 'webSearch':
      return ['websearch', raw.query, pretty(raw.action)];
    case 'dynamicToolCall':
    case 'mcpToolCall':
      return [
        [raw.server ?? raw.namespace, raw.tool].filter(Boolean).join('.'),
        pretty(raw.arguments),
        pretty(raw.error ?? raw.result ?? raw.contentItems),
      ];
    case 'collabAgentToolCall':
      return ['Agent', raw.prompt || raw.tool, pretty(raw.agentsStates)];
    case 'imageView':
      return ['View image', raw.path];
    case 'imageGeneration':
      return ['Generate image', raw.revisedPrompt ?? 'Image', raw.savedPath ?? raw.error?.message];
    case 'sleep':
      return ['Wait', raw.durationMs ? `${raw.durationMs / 1000}s` : 'Sleeping'];
    case 'reasoning':
      return raw.summary?.length ? ['Reasoning', 'Summary', raw.summary.join('\n')] : undefined;
    case 'plan':
      return ['Plan', 'Proposed plan', raw.text];
    case 'enteredReviewMode':
      return ['Review', 'Started', raw.review];
    case 'exitedReviewMode':
      return ['Review', 'Finished', raw.review];
  }
}

export function events(emit: (outs: Out[]) => void) {
  const live = new Map<string, Item>();
  const done = new Set<string>();
  const asks = new Map<
    string,
    {
      nativeId: string | number;
      thread: string;
      turn?: string;
      expire: () => void;
      answer: (answer: Decision | Answers) => boolean;
    }
  >();
  function save(item: Item) {
    emit([{ type: 'item', item, save: true }]);
  }
  function note(text: string, kind: 'notice' | 'error' = 'notice') {
    save({ ...stamp(), kind, text });
  }
  function delta(key: string, text: string, parent?: string) {
    if (done.has(key) || parent) return;
    const old = live.get(key);
    if (!old) {
      const item: Item = { ...stamp(), kind: 'message', by: 'bot', text };
      live.set(key, item);
      emit([{ type: 'item', item, save: false }]);
    } else if (old.kind === 'message') {
      old.text += text;
      emit([{ type: 'delta', itemId: old.id, text }]);
    }
  }
  function item(key: string, raw: Wire, finished: boolean, parent?: string) {
    if (done.has(key)) return;
    const old = live.get(key);
    const base = old ? { id: old.id, at: old.at, parent } : { ...stamp(), parent };
    if (finished) {
      live.delete(key);
      done.add(key);
      if (done.size > 5000) done.delete(done.values().next().value!);
    }
    if (raw.type === 'agentMessage') {
      if (finished && !parent && raw.text) save({ ...base, kind: 'message', by: 'bot', text: raw.text });
      return;
    }
    if (raw.type === 'contextCompaction' && finished && !parent) {
      note('Codex summarized the earlier conversation.');
      emit([{ type: 'context', used: null }]);
      return;
    }
    const desc = describe(raw);
    if (!desc) return;
    const [name, detail, output] = desc;
    const failed =
      ['failed', 'declined', 'interrupted', 'cancelled'].includes(raw.status) ||
      raw.success === false ||
      !!raw.exitCode;
    const previous = old?.kind === 'tool' ? old : undefined;
    const tool: Tool = {
      ...base,
      kind: 'tool',
      name,
      detail: detail?.slice(0, 1000) ?? '',
      output: output?.slice(-64000) || previous?.output || '',
      state: finished ? (failed ? 'failed' : 'done') : 'running',
    };
    if (previous?.job) tool.job = { ...previous.job, status: finished ? (failed ? 'error' : 'completed') : 'running' };
    if (!finished) live.set(key, tool);
    save(tool);
    if (finished && raw.type === 'imageGeneration' && raw.savedPath && !parent)
      save({ ...stamp(), kind: 'message', by: 'bot', text: `![Generated image](<${raw.savedPath}>)` });
    return tool;
  }
  function request(method: string, p: Wire, reply: Reply, nativeId: string | number) {
    const id = randomUUID(),
      sessionId = p.threadId;
    function pending(expire: () => void, answer: (answer: Decision | Answers) => boolean) {
      asks.set(id, { nativeId, thread: sessionId, turn: p.turnId, expire, answer });
    }
    if (method === 'item/tool/requestUserInput') {
      // Older MCP prompts omit the arguments and can offer persistent approval.
      if (
        p.questions?.some(
          (q: Wire) => q.id?.startsWith('mcp_tool_call_approval_') || q.header === 'Approve app tool call?',
        )
      ) {
        reply({ answers: {} });
        note('Codex could not show the complete app request. Declined.', 'error');
        return;
      }
      if (!p.questions?.length || p.questions.some((q: Wire) => q.isSecret)) {
        reply({ answers: {} });
        note('Codex requested an unsupported or secret answer.', 'error');
        return;
      }
      const fields: Field[] = p.questions.map((q: Wire) => ({
        key: q.id,
        title: q.header,
        description: q.question,
        multiple: false,
        custom: !!q.isOther || !q.options?.length,
        options: (q.options ?? []).map((v: Wire) => ({ value: v.label, label: v.label, description: v.description })),
      }));
      const form: Item = { ...stamp(), kind: 'form', formId: id, sessionId, fields, state: 'pending' };
      save(form);
      pending(
        () => save({ ...form, state: 'expired' }),
        (answer) => {
          if (typeof answer === 'string') return false;
          const answers: Wire = Object.create(null);
          for (const field of fields) {
            const value = answer[field.key];
            if (typeof value !== 'string' || !value.trim()) return false;
            const listed = field.options.some((o) => o.value === value);
            if (!listed && !field.custom) return false;
            answers[field.key] = {
              answers: listed || !field.options.length ? [value] : ['None of the above', `user_note: ${value}`],
            };
          }
          reply({ answers });
          save({ ...form, state: 'answered', answer });
          return true;
        },
      );
      return;
    }
    const permissions = method === 'item/permissions/requestApproval';
    const app = method === 'mcpServer/elicitation/request';
    const patch = method === 'item/fileChange/requestApproval';
    if (!permissions && !patch && !app && method !== 'item/commandExecution/requestApproval') {
      reply({ decision: 'decline' });
      note(`Unsupported Codex request: ${method}`, 'error');
      return;
    }
    if (app && (Object.keys(p.requestedSchema?.properties ?? {}).length || p.mode === 'openai/userVerification')) {
      reply({ action: 'decline' });
      note(`Unsupported app form: ${p.message ?? p.title}`, 'error');
      return;
    }
    const current = live.get(`${sessionId}:${p.itemId}`);
    // A reopened approval must include its scope even when tool output is lazy-loaded.
    const detail = [
      p.command ?? p.message ?? (current?.kind === 'tool' ? current.detail : undefined),
      p.reason,
      p.cwd,
      p.url,
      p.grantRoot,
      app && pretty(p._meta?.tool_params ?? p._meta?.tool_params_display),
      permissions ? 'For this turn:' : p.kind === 'writeStdin' ? 'Send input to the running command' : undefined,
      pretty(p.permissions ?? p.additionalPermissions),
      pretty(p.networkApprovalContext),
      patch && current?.kind === 'tool' && current.output,
    ]
      .filter(Boolean)
      .join('\n');
    if (
      !detail ||
      detail.length > 64000 ||
      (app && p._meta?.codex_approval_kind === 'mcp_tool_call' && p._meta.tool_params == null) ||
      (patch && (current?.kind !== 'tool' || !current.output || current.output.length >= 64000)) ||
      (p.availableDecisions && !p.availableDecisions.includes('accept'))
    ) {
      if (permissions) reply({ permissions: {}, scope: 'turn' });
      else if (app) reply({ action: 'decline' });
      else reply({ decision: 'decline' });
      note('Codex could not show the complete request or offer one-time approval. Declined.', 'error');
      return;
    }
    const tool: Tool = {
      ...stamp(),
      kind: 'tool',
      name: app ? p.serverName : patch ? 'Allow file changes' : permissions ? 'Allow permissions' : 'Allow command',
      detail,
      output: detail,
      state: 'running',
      ask: { canAlways: false, scope: permissions ? 'turn' : undefined, requestId: id, sessionId, state: 'pending' },
    };
    save(tool);
    pending(
      () => save({ ...tool, state: 'failed', ask: { ...tool.ask!, state: 'expired' } }),
      (answer) => {
        if (answer !== 'once' && answer !== 'reject') return false;
        const allow = answer === 'once';
        if (permissions) reply({ permissions: allow ? p.permissions : {}, scope: 'turn' });
        else if (app) reply({ action: allow ? 'accept' : 'decline', content: allow ? {} : null });
        else reply({ decision: allow ? 'accept' : 'decline' });
        save({ ...tool, state: allow ? 'done' : 'failed', ask: { ...tool.ask!, state: answer } });
        return true;
      },
    );
  }
  return {
    live,
    save,
    note,
    delta,
    item,
    request,
    asks,
    answer(id: string, value: Decision | Answers) {
      if (!asks.get(id)?.answer(value)) return false;
      asks.delete(id);
      return true;
    },
    expire(thread: string, match: { requestId: string | number } | { turn: string }) {
      for (const [id, ask] of asks) {
        if (ask.thread !== thread || ('turn' in match ? ask.turn !== match.turn : ask.nativeId !== match.requestId))
          continue;
        asks.delete(id);
        ask.expire();
      }
    },
    flush() {
      for (const item of live.values()) if (item.kind === 'message') save(item);
    },
  };
}
