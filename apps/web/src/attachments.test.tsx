import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vite-plus/test';
import { FileChips, fitTiles, PendingUploads } from './attachments';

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

test('files stay in one row, with room for the "+N" when some do not fit', () => {
  const pictures = (n: number) => Array<number>(n).fill(56);
  expect(fitTiles(pictures(5), 312)).toBe(5);
  expect(fitTiles(pictures(5), 311)).toBe(3);
  expect(fitTiles(pictures(35), 312)).toBe(4);
  expect(fitTiles([56, 128, 56, 56], 300)).toBe(2);
  // Not even one file fits beside it.
  expect(fitTiles([128, 128], 190)).toBe(0);
});

const screenshots = (n: number) => Array.from({ length: n }, (_, i) => `screenshot-${i}.jpg`);

test('35 pictures being written draw one row, and the rest is a count that shows some are still uploading', () => {
  const uploads = screenshots(35).map((name, i) => ({ key: name, name, ref: i < 34 ? ref(name) : undefined }));
  const html = draw(uploads);
  expect(html.match(/<img/g)).toHaveLength(4);
  expect(html).toContain('+31');
  expect(html).toContain('aria-label="Show all 35 files"');
  expect(html).toContain('animate-spin');
});

test('a sent message shows at most eight tiles of pictures and three of other files', () => {
  const sent = (names: string[]) =>
    renderToStaticMarkup(<FileChips files={names.map((name) => ({ id: name, name, size: 1 }))} />);
  expect(sent(screenshots(8)).match(/<img/g)).toHaveLength(8);
  expect(sent(screenshots(8))).not.toContain('Show all');
  expect(sent(screenshots(35)).match(/<img/g)).toHaveLength(7);
  expect(sent(screenshots(35))).toContain('+28');
  const documents = sent(['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf']);
  expect(documents.match(/<a /g)).toHaveLength(2);
  expect(documents).toContain('+2');
});
