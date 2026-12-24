// Turns OpenCode 2 events into our own items. Nothing outside the server sees an OpenCode event.
import type { Field, Item, Status } from '@acobot/shared';
import type { JobInfo, SessionMessageSynthetic } from '@opencode/client';
import type { OcEvent } from './opencode.ts';

type Message = Extract<Item, { kind: 'message' }>;
type Tool = Extract<Item, { kind: 'tool' }>;
type JobCard = Tool & { job: NonNullable<Tool['job']> };
type Form = Extract<Item, { kind: 'form' }>;

// `save: false` is a bubble still being written: shown live, not stored.
export type Out =
  | { type: 'item'; item: Item; save: boolean }
  | { type: 'delta'; itemId: string; text: string }
  | { type: 'status'; status: Status }
  // How full the chat's context is after its latest call. Null when a summary replaced the chat and the new size
  // is not known until the next call says.
  | { type: 'context'; used: number | null }
  // How many tokens the chat's model keeps in view.
  | { type: 'window'; tokens: number };

// Items are shown in `at` order, so no two may share a time. This clock never repeats and never goes back.
let last = 0;
export const nextAt = () => (last = Math.max(Date.now(), last + 1));

// The most text we keep of one tool's input or output.
export const MAX_TEXT = 20_000;

// What a tool works on, as the short line of its row. The whole of it is kept next to that when it does not fit.
export const target = (text: string, max = 300): Pick<Tool, 'detail' | 'input'> => ({
  detail: text.slice(0, max),
  ...(text.length > max && { input: text.slice(0, MAX_TEXT) }),
});

// Shown next to the tool name and on approval cards: what the tool works on. The model writes the input's keys in any
// order, so the keys that name the target come first (a write must show its path, not the file's contents).
const TARGET_KEYS = ['command', 'path', 'filePath', 'url', 'pattern', 'query'];
function targetOf(input: Record<string, unknown> = {}) {
  const key = TARGET_KEYS.find((k) => typeof input[k] === 'string');
  const value = key ? input[key] : Object.values(input).find((v) => typeof v === 'string');
  return target(String(value ?? ''));
}

const textOf = (content: unknown) =>
  Array.isArray(content)
    ? content
        .map((block) => (block?.type === 'text' ? String(block.text) : ''))
        .join('\n')
        .slice(0, MAX_TEXT)
    : '';

function fieldOf(raw: Record<string, any>): Field {
  return {
    key: raw.key,
    title: raw.title ?? '',
    description: raw.description ?? '',
    options: raw.options ?? [],
    multiple: raw.type === 'multiselect',
    custom: raw.custom ?? false,
  };
}

// `parent` is set on what a subagent did: the id of the tool card that started it. `subagent` says the event came
// from a subagent at all, so its ask gets a card of its own instead of landing on a nested step.
type From = { parent?: string; subagent?: boolean };

// One translator per chat. `known` is what is already stored, so an answer after a restart still finds its card.
export function createTranslator(known: Item[] = [], settledTool?: (id: string) => Tool | undefined) {
  const tools = new Map(known.filter((i): i is Tool => i.kind === 'tool').map((i) => [i.id, i]));
  const forms = new Map(known.filter((i): i is Form => i.kind === 'form').map((i) => [i.formId, i]));
  // Bubbles being written: `<message>:<ordinal>` -> bubble.
  const live = new Map<string, Message>();

  const save = (item: Item): Out => ({ type: 'item', item, save: true });
  const tool = (id: string, patch: Partial<Tool>, parent?: string): Out[] => {
    const before = tools.get(id) ?? {
      id,
      at: nextAt(),
      kind: 'tool',
      name: 'tool',
      detail: '',
      output: '',
      state: 'running',
      ...(parent ? { parent } : {}),
    };
    const next = { ...before, ...patch } as Tool;
    // A late report must not save the cached running state over a terminal result.
    if (next.job?.status === 'running') {
      const updates = refreshJob(id, next.job);
      if (updates.length) return [...updates, status()];
    }
    tools.set(id, next);
    return [save(next)];
  };
  const form = (formId: string, patch: Partial<Form>): Out[] => {
    const before = forms.get(formId);
    if (!before) return [];
    const next = { ...before, ...patch } as Form;
    forms.set(formId, next);
    return [save(next)];
  };
  const bubble = (data: Record<string, any>) => `${data.assistantMessageID}:${data.ordinal}`;

  let foreground = false;
  // OpenCode sends a shell or child session ID on tool progress, before the job starts.
  const calls = new Map<string, string>();
  const jobs = () => [...tools.values()].filter((t): t is JobCard => t.job?.status === 'running');
  const status = (): Out => {
    const waiting =
      [...tools.values()].some((t) => t.ask?.state === 'pending') ||
      [...forms.values()].some((f) => f.state === 'pending');
    return {
      type: 'status',
      status: waiting ? 'needs' : foreground ? 'working' : jobs().length ? 'background' : 'idle',
    };
  };

  // The running list tells us a task ended even when its report is unavailable.
  function retire(card: JobCard): Out[] {
    return [
      ...tool(card.id, { state: 'failed', job: { ...card.job, status: 'unknown' } }),
      ...closeSteps(card.id, card.job.childID),
    ];
  }

  function updateJob(info: JobInfo): Out[] {
    const childID = info.kind === 'subagent' ? info.childSessionID : undefined;
    const shellID = info.kind === 'shell' ? info.shellID : undefined;
    const previous = jobs().find((t) => t.job.id === info.id);
    const current = previous?.job.started === info.time.started ? previous : undefined;
    const running = info.status === 'running';
    if (!running && !current) return [];
    // A resumed child reuses its ID. Retire the old Stop button before loading its report.
    const retired: Out[] = [];
    if (previous && !current) {
      if (previous.job.started > info.time.started) return [];
      retired.push(...retire(previous));
    }
    const ref = childID ?? shellID ?? info.id;
    const id = current?.id ?? calls.get(ref) ?? 'job:' + info.id + ':' + info.time.started;
    calls.delete(ref);
    const detail =
      info.title ||
      (info.kind === 'subagent'
        ? info.description
        : info.kind === 'shell'
          ? info.command
          : info.kind === 'image' || info.kind === 'video'
            ? info.path
            : 'Code execution');
    const changes = tool(id, {
      name: info.kind,
      ...target(detail),
      // The title only names it.
      ...(info.kind === 'shell' && info.title && { input: info.command.slice(0, MAX_TEXT) }),
      job: {
        id: info.id,
        sessionID: info.sessionID,
        started: info.time.started,
        status: info.status,
        childID,
        shellID,
      },
      state: running ? 'running' : info.status === 'completed' ? 'done' : 'failed',
    });
    if (!running) changes.push(...closeSteps(id, childID));
    return [...retired, ...changes];
  }

  function resultText(text: string) {
    return text
      .replace(/^<(?:background-result|subagent)\b[^>]*>\s*/, '')
      .replace(/\s*<\/(?:background-result|subagent)>$/, '')
      .slice(0, MAX_TEXT);
  }

  function outcome(state: unknown) {
    return state === 'completed' || state === 'cancelled' || state === 'error' ? state : 'unknown';
  }

  function recover(missed: JobCard[], results: SessionMessageSynthetic[], running: JobInfo[]): Out[] {
    const outs: Out[] = [];
    for (const t of missed) {
      // A live update may have finished the task while the report was loading.
      const next = running.find((info) => info.id === t.job.id && info.time.started > t.job.started);
      const card = tools.get(t.id);
      if (card?.job?.status !== 'unknown' || card.job.id !== t.job.id || card.job.started !== t.job.started) continue;
      // OpenCode removes finished jobs. Their reports remain in the session's messages.
      const result = results.find(
        (r) =>
          r.time.created >= t.job.started &&
          (!next || r.time.created < next.time.started) &&
          (r.metadata?.jobID === t.job.id || (t.job.childID && r.metadata?.childID === t.job.childID)),
      );
      if (!result) continue;
      const resultStatus = outcome(result.metadata?.state);
      outs.push(
        ...tool(t.id, {
          state: resultStatus === 'completed' ? 'done' : 'failed',
          job: { ...t.job, status: resultStatus },
          output: resultText(result.text),
        }),
      );
    }
    return [...outs, status()];
  }

  function restore(active: boolean, running: JobInfo[], missed: JobCard[]): Out[] {
    foreground = active;
    const outs = missed.flatMap(retire);
    for (const info of running)
      if (!jobs().some((t) => t.job.id === info.id && t.job.started === info.time.started))
        outs.push(...updateJob(info));
    if (!active) outs.push(...settle());
    return [...outs, status()];
  }

  function translate(event: OcEvent, from?: From): Out[] {
    const d = event.data;
    switch (event.type) {
      case 'session.execution.started':
        foreground = true;
        return [status()];
      case 'session.execution.succeeded':
        return [...settle(), status()];
      case 'session.execution.interrupted':
        return [
          ...settle(),
          save({ id: `notice:${nextAt()}`, at: nextAt(), kind: 'notice', text: 'Stopped' }),
          status(),
        ];
      case 'session.execution.failed': {
        const text = d.error?.message ?? 'Something went wrong.';
        return [...settle(), save({ id: `error:${nextAt()}`, at: nextAt(), kind: 'error', text }), status()];
      }

      case 'session.text.started': {
        const item: Message = { id: bubble(d), at: nextAt(), kind: 'message', by: 'bot', text: '' };
        live.set(item.id, item);
        return [{ type: 'item', item, save: false }];
      }
      case 'session.text.delta': {
        const item = live.get(bubble(d));
        if (!item) return [];
        item.text += d.delta;
        return [{ type: 'delta', itemId: item.id, text: d.delta }];
      }
      case 'session.text.ended': {
        const item = live.get(bubble(d)) ?? { id: bubble(d), at: nextAt(), kind: 'message', by: 'bot', text: '' };
        live.delete(item.id);
        return [save({ ...item, text: d.text })];
      }

      // Also when OpenCode does it by itself because the chat got too long. How big the chat is after a summary is
      // not known until the next call says, so the bar hides until then.
      case 'session.compaction.ended':
        return [
          save({ id: `notice:${nextAt()}`, at: nextAt(), kind: 'notice', text: 'Summed up the chat so far' }),
          { type: 'context', used: null },
        ];
      case 'session.compaction.failed':
        return [
          save({
            id: `error:${nextAt()}`,
            at: nextAt(),
            kind: 'error',
            text: `Could not sum up the chat: ${d.error?.message ?? 'unknown error'}`,
          }),
        ];

      // What one call took, the way a context window counts it: what it read, fresh or cached, plus what it wrote.
      // These are the call's own tokens; `session.usage.updated` is the whole session added up, which is not this.
      // A call that was stopped or failed may still have read the chat, so it counts too. One that never got as far
      // as reporting has no counts.
      case 'session.step.ended':
      case 'session.step.failed': {
        const t = d.tokens;
        return t ? [{ type: 'context', used: t.input + t.output + t.reasoning + t.cache.read + t.cache.write }] : [];
      }

      case 'experimental.job.updated':
        return [...updateJob(d.info), status()];
      case 'session.inbox.enqueued':
      case 'session.synthetic': {
        const result =
          event.type === 'session.synthetic' ? d : d.item?.type === 'synthetic' ? d.item.payload : undefined;
        const meta = result?.metadata;
        const card = [...tools.values()].findLast(
          (t) => t.job && (t.job.id === meta?.jobID || (meta?.childID && t.job.childID === meta.childID)),
        );
        if (!card || !result?.text) return [];
        const output = resultText(result.text);
        if (card.job?.status !== 'unknown') return tool(card.id, { output });
        const resultStatus = outcome(meta.state);
        return tool(card.id, {
          output,
          job: { ...card.job, status: resultStatus },
          state: resultStatus === 'completed' ? 'done' : 'failed',
        });
      }
      case 'session.tool.progress': {
        const meta = d.metadata;
        const ref = meta?.sessionID ?? meta?.shellID ?? meta?.jobID;
        if (ref) calls.set(ref, d.id);
        const progress = meta?.message ?? meta?.output ?? meta?.progress;
        const card = tools.get(d.id);
        if (!card || typeof progress !== 'string') return [];
        return [{ type: 'item', save: false, item: { ...card, progress: progress.slice(-500) } }];
      }
      case 'session.tool.input.started':
        return tool(d.id, { name: d.name }, from?.parent);
      case 'session.tool.called':
        return tool(d.id, targetOf(d.input), from?.parent);
      // Only cards the chat already shows are finished. A subagent's other steps stay out of the chat.
      case 'session.tool.success': {
        const card = tools.get(d.id);
        if (card?.job) return [];
        const output = card?.name === 'subagent' ? resultText(textOf(d.content)) : textOf(d.content);
        return card ? tool(d.id, { state: 'done', output }, from?.parent) : [];
      }
      case 'session.tool.failed':
        return tools.has(d.id)
          ? tool(d.id, { state: 'failed', output: String(d.error?.message ?? '').slice(0, MAX_TEXT) }, from?.parent)
          : [];

      // An ask made while running a tool lands on that tool's card. One from a subagent's tool, or from no tool,
      // gets a card of its own made from the ask.
      case 'permission.asked': {
        if (!from?.subagent) foreground = true;
        const id = from?.subagent ? d.id : (d.source?.id ?? d.id);
        const ask = { requestId: d.id, sessionId: d.sessionID!, state: 'pending' as const };
        const card =
          tools.has(id) && !from?.subagent
            ? tool(id, { ask })
            : tool(id, { name: d.action, detail: d.resources.join('\n'), ask });
        return [...card, { type: 'status', status: 'needs' }];
      }
      case 'permission.replied': {
        const card = [...tools.values()].find((t) => t.ask?.requestId === d.requestID);
        if (!card) return [];
        // An ask with no tool behind it has nothing more to wait for once it is answered.
        const done =
          card.id === d.requestID ? { state: d.reply === 'reject' ? ('failed' as const) : ('done' as const) } : {};
        return [...tool(card.id, { ...done, ask: { ...card.ask!, state: d.reply } }), status()];
      }

      case 'form.created': {
        if (!from?.subagent) foreground = true;
        const raw = d.form;
        const item: Form = {
          id: raw.id,
          at: nextAt(),
          kind: 'form',
          formId: raw.id,
          sessionId: raw.sessionID,
          fields: raw.fields.map(fieldOf),
          state: 'pending',
        };
        forms.set(raw.id, item);
        return [save(item), { type: 'status', status: 'needs' }];
      }
      case 'form.replied':
        return [...form(d.id, { state: 'answered', answer: d.answer }), status()];
      case 'form.cancelled':
        return [...form(d.id, { state: 'cancelled' }), status()];
    }
    return [];
  }

  // A reply ending only closes its own steps. A background agent can still be asking a question.
  function closeSteps(parent?: string, childID?: string) {
    const outs: Out[] = [];
    const belongs = (session: string) =>
      parent ? session === childID : !jobs().some((t) => t.job.childID === session);
    for (const t of tools.values()) {
      if (t.job?.status === 'running' || t.job?.status === 'unknown') continue;
      if (t.ask?.state === 'pending') {
        if (!belongs(t.ask.sessionId)) continue;
        outs.push(...tool(t.id, { ask: { ...t.ask, state: 'expired' } }));
      } else if (parent ? t.parent !== parent : t.parent && tools.get(t.parent)?.job?.status === 'running') continue;
      if (t.state === 'running') outs.push(...tool(t.id, { state: 'failed' }));
      tools.delete(t.id);
    }
    for (const f of forms.values()) {
      if (!belongs(f.sessionId)) continue;
      if (f.state === 'pending') outs.push(...form(f.formId, { state: 'expired' }));
      forms.delete(f.formId);
    }
    for (const [ref, id] of calls) if (!tools.has(id)) calls.delete(ref);
    return outs;
  }

  // A task can be cleared in storage without this stream receiving the final update.
  function refreshJob(id: string, job: JobCard['job']): Out[] {
    const card = settledTool?.(id);
    if (card?.job?.id !== job.id || card.job.started !== job.started) return [];
    if (card.job.status === 'running' || card.job.status === 'unknown') return [];
    tools.set(id, card);
    return [{ type: 'item', item: card, save: false }, ...closeSteps(id, job.childID)];
  }

  function settle(): Out[] {
    foreground = false;
    const outs = [...live.values()].filter((m) => m.text).map(save);
    live.clear();
    return [...outs, ...jobs().flatMap(({ id, job }) => refreshJob(id, job)), ...closeSteps()];
  }

  // The session a waiting card's answer goes to, or undefined if no card waits for this id.
  const askedBy = (id: string) =>
    [...tools.values()].find((t) => t.ask?.state === 'pending' && t.ask.requestId === id)?.ask?.sessionId ??
    forms.get(id)?.sessionId;

  return { translate, settle, jobs, status, restore, recover, askedBy, live: () => [...live.values()] };
}
