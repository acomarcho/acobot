import type { Artifact, Chat, Comment, Item } from '@acobot/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vite-plus/test';

Object.assign(globalThis, { location: new URL('https://acobot.test'), matchMedia: () => ({ matches: false }) });
const { ArtifactPanel, Artifacts, InMessage, readPicker } = await import('./artifacts');
const { Markdown, Messages } = await import('./ui');

const comment = (id: string, sent = false): Comment => ({
  id,
  sent,
  text: `Fix ${id}`,
  tag: 'p',
  selector: 'p.lede',
  html: '<p class="lede">Up 4%</p>',
  near: 'Sales [Up 4%]',
});
const sales: Artifact = { id: 'x', title: 'Sales', version: 3, comments: [comment('a'), comment('b')] };
const chat = { id: 'c', status: 'idle' } as Chat;
const draw = (item: Partial<Extract<Item, { kind: 'message' }>>, list = [sales]) =>
  renderToStaticMarkup(
    <Artifacts.Provider value={{ list, open: () => {} }}>
      <InMessage.Provider value={item}>
        <Markdown text="![Sales report](/w/sales.html)" />
      </InMessage.Provider>
    </Artifacts.Provider>,
  );

test('a page the bot made shows as a card with its preview, title and waiting comments', () => {
  const html = draw({ artifacts: { '/w/sales.html': 'x' } });
  expect(html).toContain('aria-label="Open Sales"');
  expect(html).toContain('src="/api/artifacts/x?v=3"');
  expect(html).toContain('sandbox="allow-scripts"');
  expect(html).toMatch(/<\/svg>2<\/span>/);
  expect(html).not.toContain('Open in a new tab');
});

test('any other page keeps its frame, and one still being written only holds the place of the card', () => {
  const other = draw({});
  expect(other).toContain('src="https://acobot.test/api/shown?path=%2Fw%2Fsales.html"');
  expect(other).toContain('Open in a new tab');
  const writing = draw({ live: true });
  expect(writing).toContain('Sales report');
  expect(writing).not.toContain('<iframe');
  expect(writing).not.toContain('<button');
});

test('a sent batch shows what was asked without the parts only the bot needs', () => {
  const items: Item[] = [
    {
      id: 'm',
      at: 1,
      kind: 'message',
      by: 'user',
      text: 'Comments on the artifact /w/sales.html. Edit that file\n\n1. Say 5%\n   <p class="lede">',
      batch: { artifact: 'x', title: 'Sales', comments: ['Say 5%', 'Make it blue'] },
    },
  ];
  const html = renderToStaticMarkup(<Messages items={items} chat={chat} />);
  expect(html).toContain('<li>Say 5%</li><li>Make it blue</li>');
  expect(html).not.toContain('Edit that file');
});

test('the panel sandboxes the page and sends only what waits', () => {
  const panel = (comments: Comment[], status: Chat['status'] = 'idle') =>
    renderToStaticMarkup(
      <ArtifactPanel artifact={{ ...sales, comments }} chat={{ ...chat, status }} onClose={() => {}} />,
    );
  const html = panel([comment('a'), comment('b')]);
  expect(html).toContain('src="/api/artifacts/x?pick&amp;v=3"');
  expect(html).toContain('sandbox="allow-scripts allow-popups"');
  expect(html).not.toContain('allow-same-origin');
  expect(html).toContain('Send 2');
  const working = panel([comment('a', true), comment('b')], 'working');
  expect(working).toContain('Send 1');
  expect(working).toContain('aria-label="Editing"');
  expect(panel([comment('a', true)], 'working')).not.toContain('Send ');
  expect(panel([comment('a', true)], 'needs')).toContain('Answer in chat');
  // It stopped without doing them, so they can go again.
  expect(panel([comment('a', true), comment('b')])).toContain('Send 2');
});

test('only known messages from a page count, cut down to plain numbers and short text', () => {
  for (const bad of [null, 'pick', {}, { picker: 'send' }, { type: 'state' }]) expect(readPicker(bad)).toBeNull();
  expect(readPicker({ picker: 'ready' })).toEqual({ kind: 'ready' });
  expect(readPicker({ picker: 'pick', tag: 'p'.repeat(99), selector: {}, html: 'x'.repeat(9999), extra: 1 })).toEqual({
    kind: 'pick',
    anchor: { tag: 'p'.repeat(40), selector: '', html: 'x'.repeat(500), near: '' },
  });
  const state = {
    picker: 'state',
    hovered: { x: 'a', y: 2, width: Infinity, height: 4 },
    picked: 7,
    watched: [null, {}],
  };
  expect(readPicker(state)).toEqual({
    kind: 'state',
    view: {
      hovered: { x: 0, y: 2, width: 0, height: 4 },
      tag: '',
      picked: null,
      watched: [null, { x: 0, y: 0, width: 0, height: 0 }],
      scroll: [0, 0],
    },
  });
});
