import { renderToStaticMarkup } from 'react-dom/server';
import { Streamdown } from 'streamdown';
import { expect, test } from 'vite-plus/test';

Object.assign(globalThis, { location: new URL('https://acobot.test') });
const { components, shownPlugins, ShownFile } = await import('./shown');
const { Markdown } = await import('./ui');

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
  for (const path of ['site%2Freport.html', 'site%2Freport.htm']) {
    const html = renderToStaticMarkup(<ShownFile src={`https://acobot.test/api/shown?path=${path}`} alt="Report" />);
    expect(html).toContain('<iframe');
    expect(html).toContain('sandbox="allow-scripts allow-popups"');
    expect(html).toContain('Open in a new tab');
  }
});

test('an image from another site, or an inline data image, is not loaded', () => {
  const external = draw('![Tracking pixel](https://example.com/pixel.png)');
  expect(external).not.toContain('example.com');
  const inline = draw('![Inline](data:image/png;base64,iVBORw0KGgo=)');
  expect(inline).not.toContain('data:image');
});

test('a still-streaming image keeps the default placeholder, not a broken image', () => {
  const html = renderToStaticMarkup(<ShownFile src="streamdown:incomplete-image" alt="Chart" />);
  expect(html).toContain('data-incomplete="true"');
  expect(html).not.toContain('src="streamdown');
  expect(html).not.toContain('View Chart');
});

test('Markdown uses the shown plugins and components', () => {
  const page = renderToStaticMarkup(<Markdown text="![Report](out/report.html)" />);
  expect(page).toContain('<iframe');
  const image = renderToStaticMarkup(<Markdown text="![Chart](out/chart.png)" />);
  expect(image).toContain('src="https://acobot.test/api/shown?path=out%2Fchart.png"');
});
