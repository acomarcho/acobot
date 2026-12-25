import { resolveObjectURL } from 'node:buffer';
import { afterEach, expect, test, vi } from 'vite-plus/test';
import { fileUrl, uploadFile } from './upload';

const REMOTE = '6f3e1c1e-2a0a-4a5e-9a1e-9b1f4a0e2c3d';

// The server's answer to one upload. Gives back the bytes it was sent.
const answer = (body: object, status = 200) => {
  const post = vi.fn<typeof fetch>(async () => Response.json(body, { status }));
  vi.stubGlobal('fetch', post);
  return async () => new Uint8Array(await new Response(post.mock.calls[0][1]!.body).arrayBuffer());
};
const file = (name: string) => new File([new Uint8Array([1, 2, 3])], name);

afterEach(() => vi.unstubAllGlobals());

test('a picture sent from this page is shown from a copy of its bytes', async () => {
  const received = answer({ id: 'cat', name: 'cat.png', size: 3 });
  const picked = file('cat.png');
  expect(await uploadFile(picked, REMOTE)).toEqual({ id: 'cat', name: 'cat.png', size: 3 });
  expect(await received()).toEqual(new Uint8Array([1, 2, 3]));

  const url = fileUrl('cat', REMOTE);
  expect(url).toMatch(/^blob:/);
  const shown = resolveObjectURL(url)!;
  expect(shown.type).toBe('image/png');
  expect(new Uint8Array(await shown.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
});

test('anything else is shown from the server', async () => {
  answer({ id: 'notes', name: 'notes.pdf', size: 3 });
  await uploadFile(file('notes.pdf'), '');
  expect(fileUrl('notes', '')).toBe('/api/files/notes');

  answer({ id: 'failed', error: 'The disk is full.' }, 500);
  await expect(uploadFile(file('dog.png'), '')).rejects.toThrow('The disk is full.');
  expect(fileUrl('failed', '')).toBe('/api/files/failed');

  expect(fileUrl('unknown', REMOTE)).toBe(`/api/remote/${REMOTE}/api/files/unknown`);
});
