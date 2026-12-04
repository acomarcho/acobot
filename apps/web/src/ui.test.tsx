import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vite-plus/test';
import { FileChips, PendingUploads } from './ui';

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
