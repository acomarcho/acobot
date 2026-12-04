import { renderToStaticMarkup } from 'react-dom/server';
import { Streamdown } from 'streamdown';
import { expect, test } from 'vite-plus/test';

Object.assign(globalThis, { location: new URL('https://acobot.test') });
const { components, shownPlugins, ShownFile } = await import('./shown');

const draw = (text: string) =>
  renderToStaticMarkup(
    <Streamdown rehypePlugins={shownPlugins()} components={components}>
      {text}
    </Streamdown>,
  );

test('an image path in a reply points at the shown route and keeps the preview', () => {
  const html = draw('![Revenue chart](out/revenue.png)');
  expect(html).toContain('src="https://acobot.test/api/shown?path=out%2Frevenue.png"');
  expect(html).toContain('aria-label="View Revenue chart"');
});

test('an html path becomes a sandboxed frame with a way to open it in a tab', () => {
  const html = renderToStaticMarkup(
    <ShownFile src="https://acobot.test/api/shown?path=site%2Freport.html" alt="Report" />,
  );
  expect(html).toContain('<iframe');
  expect(html).toContain('sandbox="allow-scripts allow-forms allow-popups"');
  expect(html).toContain('Open in a new tab');
});

test('an image from another site is not loaded', () => {
  const html = draw('![Tracking pixel](https://example.com/pixel.png)');
  expect(html).not.toContain('example.com');
});
