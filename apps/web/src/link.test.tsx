import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vite-plus/test';

Object.assign(globalThis, { location: new URL('https://acobot.test') });
const { Link } = await import('./link');
const { Markdown } = await import('./ui');

test('a link in a reply is a real link that opens a new tab', () => {
  for (const text of ['Read [the guide](https://example.com/guide).', 'Read https://example.com/guide first.']) {
    const html = renderToStaticMarkup(<Markdown text={text} />);
    expect(html).toMatch(/<a href="https:\/\/example.com\/guide" target="_blank" rel="noreferrer"/);
  }
});

test('a link whose address is still being written goes nowhere', () => {
  const html = renderToStaticMarkup(<Markdown text="Read [the guide](https://exam" />);
  expect(html).toContain('the guide</a>');
  expect(html).not.toContain('href');
});

test('a plain click asks first, and Ctrl or Cmd click is left to the browser', () => {
  let link!: ReactElement<{ onClick: (event: object) => void }>;
  function Probe() {
    const drawn = Link({ href: 'https://example.com', children: 'Guide' }) as ReactElement<{ children: [typeof link] }>;
    link = drawn.props.children[0];
    return drawn;
  }
  renderToStaticMarkup(<Probe />);
  const asks = (keys: object) => {
    const preventDefault = vi.fn();
    link.props.onClick({ ctrlKey: false, metaKey: false, ...keys, preventDefault });
    return preventDefault.mock.calls.length === 1;
  };
  expect(asks({})).toBe(true);
  expect(asks({ ctrlKey: true })).toBe(false);
  expect(asks({ metaKey: true })).toBe(false);
});
