import type { Chat, Item } from '@acobot/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vite-plus/test';
import { FileChips, Messages, PendingUploads } from './ui';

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

test('a running subagent shows how many steps it took, and they stay inside its card', () => {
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
    createdAt: 0,
    pinnedAt: null,
    updatedAt: 0,
    automationId: null,
    groupId: null,
  };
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
  const active = renderToStaticMarkup(
    <Messages
      chat={chat}
      items={[task, items[1], { id: 'reply', at: 3, kind: 'message', by: 'bot', text: 'Waiting for review' }]}
    />,
  );
  expect(active).toContain('aria-label="Working"');
  expect(active).toContain('1 background task');
  expect(active).toContain('aria-label="Stop general"');
  expect(active).toContain('echo hi');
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
