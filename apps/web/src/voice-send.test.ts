// How a take's sound goes out while the server is slow to answer. The hook runs without a page: React, the microphone
// and the server are small stand-ins.
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';
import { useVoice } from './voice';

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (first: unknown) => [first, () => {}],
  useRef: (current: unknown) => ({ current }),
  useEffect: () => {},
}));

let port: { onmessage(event: { data: Float32Array }): void; close(): void };
// Every request with sound: its take, the first sample of each piece in it, and how to answer it.
let posts: { take: string; pieces: number[]; answer: () => void }[];

beforeEach(() => {
  posts = [];
  let takes = 0;
  vi.stubGlobal('window', { isSecureContext: true });
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } });
  vi.stubGlobal(
    'AudioContext',
    class {
      sampleRate = 16000;
      audioWorklet = { addModule: async () => {} };
      createMediaStreamSource = () => ({ connect() {} });
      close = async () => {};
    },
  );
  vi.stubGlobal(
    'AudioWorkletNode',
    class {
      port = (port = { onmessage() {}, close() {} });
      disconnect() {}
    },
  );
  vi.stubGlobal('fetch', async (path: string, { body }: { body: BodyInit }) => {
    if (path === '/api/voice') return Response.json({ id: `take${++takes}`, text: '' });
    if (path.endsWith('/cancel')) return Response.json({ ok: true });
    const sound = new Int16Array(await new Response(body).arrayBuffer());
    const pieces = Array.from({ length: sound.length / 4000 }, (_, i) => sound[i * 4000]);
    return new Promise((resolve) =>
      posts.push({ take: path.split('/').pop()!, pieces, answer: () => resolve(Response.json({ text: '' })) }),
    );
  });
});
afterEach(() => vi.unstubAllGlobals());

// One quarter second of sound, all of it the sample `n`. The half keeps rounding from making it one less.
const say = (n: number) => port.onmessage({ data: new Float32Array(4000).fill((n + 0.5) / 32767) });
const sent = () => posts.map(({ take, pieces }) => [take, pieces]);

test('sound heard during a slow request goes out together in the next one, in order', async () => {
  const voice = useVoice(() => {});
  await voice.start();
  say(1);
  await vi.waitFor(() => expect(posts).toHaveLength(1));
  for (const n of [2, 3, 4]) say(n);
  posts[0].answer();
  await vi.waitFor(() => expect(posts).toHaveLength(2));
  posts[1].answer();
  say(5);
  await vi.waitFor(() => expect(posts).toHaveLength(3));
  expect(sent()).toEqual([
    ['take1', [1]],
    ['take1', [2, 3, 4]],
    ['take1', [5]],
  ]);
});

test('a take started while a cancelled one still waits for its answer keeps all its sound', async () => {
  const voice = useVoice(() => {});
  await voice.start();
  say(1);
  await vi.waitFor(() => expect(posts).toHaveLength(1));
  say(2);
  voice.cancel();
  await voice.start();
  say(3);
  say(4);
  posts[0].answer();
  await vi.waitFor(() => expect(posts).toHaveLength(2));
  expect(sent()).toEqual([
    ['take1', [1]],
    ['take2', [3, 4]],
  ]);
});
