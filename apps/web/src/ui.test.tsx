import type { Chat, Item } from '@acobot/shared';
import type { ContextType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vite-plus/test';
import { Ctx } from './store';
import { cutBefore } from './timeline';
import { Dock, FileChips, GroupRow, headline, Messages, PendingUploads, Preview, signOf } from './ui';

const ref = (name: string) => ({ id: '6f3e1c1e-2a0a-4a5e-9a1e-9b1f4a0e2c3d', name, size: 3 });
const draw = (uploads: Parameters<typeof PendingUploads>[0]['uploads']) =>
  renderToStaticMarkup(<PendingUploads uploads={uploads} onRemove={() => {}} />);

test('an attached image shows as a clickable preview, the way it will in the message', () => {
  const html = draw([{ key: 'a', name: 'cat.png', ref: ref('cat.png') }]);
  expect(html).toContain('src="/api/files/6f3e1c1e-2a0a-4a5e-9a1e-9b1f4a0e2c3d"');
  expect(html).toContain('aria-label="View cat.png"');
  expect(html).toContain('aria-label="Remove cat.png"');
  // The big view only exists once the preview is clicked.
  expect(html).not.toContain('<dialog');
});

test('a file that is not an image keeps its name, and one still uploading shows a spinner', () => {
  const html = draw([
    { key: 'a', name: 'notes.txt', ref: ref('notes.txt') },
    { key: 'b', name: 'still-going.png' },
  ]);
  expect(html).toContain('notes.txt');
  expect(html).toContain('still-going.png');
  expect(html).toContain('animate-spin');
  expect(html).not.toContain('View ');
});

const chat: Chat = {
  engine: 'opencode',
  id: 'c',
  botId: 'b',
  title: 'Delegating',
  preview: '',
  access: 'full',
  model: '',
  reasoning: '',
  contextUsed: null,
  contextWindow: null,
  status: 'working',
  statusAt: 0,
  unread: false,
  failed: false,
  createdAt: 0,
  pinnedAt: null,
  updatedAt: 0,
  automationId: null,
  groupId: null,
};
const step = (id: string, extra: Partial<Extract<Item, { kind: 'tool' }>> = {}): Item => ({
  id,
  at: 1,
  kind: 'tool',
  name: 'shell',
  detail: `run ${id}`,
  output: '',
  state: 'done',
  ...extra,
});

test('a running subagent shows how many steps it took, and they stay inside its card', () => {
  const items: Item[] = [
    { id: 'sub', at: 1, kind: 'tool', name: 'subagent', detail: 'general', output: '', state: 'running' },
    {
      id: 'shell',
      at: 2,
      parent: 'sub',
      kind: 'tool',
      name: 'shell',
      detail: 'echo hi',
      output: '',
      state: 'running',
    },
  ];
  const html = renderToStaticMarkup(<Messages chat={chat} items={items} />);
  expect(html).toContain('subagent');
  expect(html).toContain('1 step');
  expect(html).toContain('aria-expanded="false"');
  // The step is not laid out in the chat: it opens inside the subagent's card.
  expect(html).not.toContain('echo hi');
  Object.assign(globalThis, { location: new URL('https://acobot.test') });
  const task = { ...items[0], job: { id: 'review', sessionID: 's', started: 1, status: 'running' as const } };
  // It also sits on the message box, where it stays in view and can be stopped.
  const dock = renderToStaticMarkup(<Dock chat={chat} items={[task, items[1]]} />);
  expect(dock).toContain('1 background task');
  expect(dock).toContain('aria-label="Stop general"');
  expect(dock).toContain('echo hi');
});

test('the goal and what runs in the background sit on the message box, and a long list folds', () => {
  const draw = (pending: string[], items: Item[] = []) =>
    renderToStaticMarkup(<Dock chat={{ ...chat, pending }} items={items} />);
  expect(draw([])).toBe('');
  const goal = draw(['Goal: All tests pass']);
  expect(goal).toContain('aria-label="Goal"');
  expect(goal).toContain('All tests pass');
  expect(goal).not.toContain('Goal: ');
  const two = draw(['Watch the build', 'Wakes up at 16:30']);
  expect(two).toContain('Watch the build');
  expect(two).toContain('Wakes up at 16:30');
  const job = step('bench', { state: 'running', job: { id: 'j', sessionID: 's', started: 1, status: 'running' } });
  const three = draw(['Goal: Ship it', 'Watch the build', 'Wakes up at 16:30'], [job]);
  expect(three).toContain('Ship it');
  expect(three).toContain('3 background tasks');
  expect(three).toContain('aria-expanded="false"');
  expect(three).not.toContain('Watch the build');
});

test('a row says what a command does, not how it gets ready', () => {
  expect(headline('cd ~/work && pnpm test')).toBe('pnpm test');
  expect(headline('cd "my work"\nset -euo pipefail\n\nfor f in *; do echo $f; done')).toBe(
    'for f in *; do echo $f; done',
  );
  expect(headline(`/bin/bash -lc 'cd /srv && git status'`)).toBe('git status');
  // Cut before its closing quote.
  expect(headline('/bin/bash -lc "set -eu; docker ps')).toBe('docker ps');
  expect(headline('/usr/bin/zsh -lc ls')).toBe('ls');
  for (const same of [
    'cd ~/work',
    'cdk deploy && echo done',
    'cd ~/work || exit 1; ls',
    'set up the tests; run them',
    'packages/web/src/ui.tsx',
  ])
    expect(headline(same)).toBe(same);
});

test('a long background command takes one line until you open it, on every screen', () => {
  const command = 'cd ~/work\n' + 'node bench.mjs --rounds 400\n'.repeat(30);
  const job = step('bench', {
    detail: command.slice(0, 300),
    input: command,
    state: 'running',
    job: { id: 'j', sessionID: 's', started: 1, status: 'running' },
  });
  const html = renderToStaticMarkup(<Dock chat={{ ...chat, pending: [command] }} items={[job]} />);
  expect(html.match(/aria-expanded="false"/g)).toHaveLength(2);
  expect(html).not.toContain('cd ~/work');
  expect(html).not.toContain('wrap-anywhere');
  // In the chat a running command opens too, before it has any output.
  expect(renderToStaticMarkup(<Messages chat={chat} items={[job]} />)).toContain('aria-expanded="false"');
});

test('a long run of steps shows the last few, and says how many earlier ones failed', () => {
  const draw = (items: Item[]) => renderToStaticMarkup(<Messages chat={chat} items={items} />);
  const long = Array.from({ length: 9 }, (_, i) => step(String(i), { state: i === 2 ? 'failed' : 'done' }));
  const html = draw(long);
  expect(html).toContain('5 earlier steps');
  expect(html).toContain('1 failed');
  expect(html).not.toContain('run 4<');
  expect(html).toContain('run 5<');
  expect(html).toContain('run 8<');
  // One that still runs stays in view.
  expect(draw(long.map((x, i) => (i === 1 ? step('1', { state: 'running' }) : x)))).toContain('run 1<');
  // Folding one step away would save nothing.
  expect(draw(long.slice(0, 5))).not.toContain('earlier steps');
});

test('an approval shows the whole command, also when its row would cut it', () => {
  const ask = { requestId: 'r', sessionId: 's', state: 'pending' as const };
  const card = step('danger', { state: 'running', detail: 'echo start', input: 'echo start && rm -rf build', ask });
  const html = renderToStaticMarkup(
    <Ctx.Provider value={{} as ContextType<typeof Ctx>}>
      <Messages chat={chat} items={[card]} />
    </Ctx.Provider>,
  );
  expect(html).toContain('rm -rf build');
});

test('steps that wait for an answer are never folded away', () => {
  const ask = step('danger', { state: 'running', ask: { requestId: 'r', sessionId: 's', state: 'pending' } });
  const html = renderToStaticMarkup(
    <Ctx.Provider value={{} as ContextType<typeof Ctx>}>
      <Messages chat={chat} items={[ask, ...Array.from({ length: 9 }, (_, i) => step(String(i)))]} />
    </Ctx.Provider>,
  );
  expect(html).toContain('run danger');
  expect(html).toContain('Allow once');
});

test('a sent image uses the same preview, and any other file still opens from its name', () => {
  const html = renderToStaticMarkup(
    <FileChips
      files={[
        { id: 'img', name: 'cat.png', size: 3 },
        { id: 'doc', name: 'notes.txt', size: 4 },
      ]}
    />,
  );
  expect(html).toContain('src="/api/files/img"');
  expect(html).toContain('aria-label="View cat.png"');
  expect(html).toContain('href="/api/files/doc"');
  expect(html).toContain('notes.txt');
  expect(html).not.toContain('View notes.txt');
});

test('a long run of steps counts as one block when old rows are dropped', () => {
  const say = (at: number): Item => ({ id: `m${at}`, at, kind: 'message', by: 'user', text: 'hi' });
  const step = (at: number): Item => ({
    id: `s${at}`,
    at,
    kind: 'tool',
    name: 'read',
    detail: 'a.ts',
    output: '',
    state: 'done',
  });
  const run = Array.from({ length: 90 }, (_, i) => step(10 + i));
  const items = [say(1), say(2), say(3), ...run, say(200)];
  // Five blocks: three messages, the run and the answer.
  expect(cutBefore(items, 48)).toBe(0);
  // It never cuts through the run.
  expect(cutBefore(items, 2)).toBe(10);
  expect(cutBefore(items, 3)).toBe(3);
  expect(cutBefore(items, 1, 10)).toBe(3);
});

test('a chat shows one sign: what it is doing, else what is new in it', () => {
  const idle: Chat = { ...chat, status: 'idle' };
  expect(signOf(idle)).toBe(undefined);
  expect(signOf({ ...idle, unread: true })).toBe('unread');
  expect(signOf({ ...idle, unread: true, failed: true })).toBe('failed');
  // Seen, so it is no news any more.
  expect(signOf({ ...idle, failed: true })).toBe(undefined);
  for (const status of ['working', 'background', 'needs'] as const)
    expect(signOf({ ...chat, status, unread: true, failed: true })).toBe(status);
});

test('a chat that failed says why in the list, in red until it is opened', () => {
  const failed: Chat = { ...chat, status: 'idle', unread: true, failed: true, preview: 'Out of credits' };
  expect(renderToStaticMarkup(<Preview chat={failed} />)).toBe('<span class="text-bad">Out of credits</span>');
  expect(renderToStaticMarkup(<Preview chat={{ ...failed, unread: false }} />)).not.toContain('text-bad');
});

test('a group shows the most urgent sign in it, and only that one', () => {
  const signs = (...members: Partial<Chat>[]) => {
    const group = { id: 'g', name: 'Group', createdAt: 0, updatedAt: 0, pinnedAt: null };
    const html = renderToStaticMarkup(
      <GroupRow
        group={{ ...group, members: members.map((x) => ({ ...chat, status: 'idle', ...x })) }}
        expanded={false}
        unsent={false}
        toggle={() => {}}
        onNew={() => {}}
      >
        {null}
      </GroupRow>,
    );
    return [...html.matchAll(/role="img" aria-label="([^"]+)"/g)].map((m) => m[1]);
  };
  const unread = { unread: true };
  const failed = { unread: true, failed: true };
  expect(signs({})).toEqual([]);
  expect(signs(unread, { status: 'background' })).toEqual(['In background']);
  expect(signs(unread, { status: 'background' }, { status: 'working' })).toEqual(['Working']);
  expect(signs({ status: 'working' }, failed, unread)).toEqual(['Failed']);
  expect(signs(failed, { status: 'working' }, { status: 'needs' })).toEqual(['Needs you']);
});
