// Voice input: the model list, its download, and takes that turn speech into words. The engine and the network are
// fakes here, so no test downloads a real model or hears anything.
import { VOICE_MAX_MS } from '@acobot/shared';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import { openVoice, type Engine, type Model } from './voice.ts';

const WORK = join(tmpdir(), 'acobot-voice-');
const clean: (() => void)[] = [];
const folder = () => {
  const dir = mkdtempSync(join(WORK + '-'));
  clean.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// Two files, 4 bytes each, so a download in a test is instant.
const model = (id: string): Model => ({
  id,
  name: id,
  bytes: 8,
  languages: 'one',
  kind: 'parakeet',
  folder: id,
  files: [
    { name: 'a.onnx', bytes: 4, url: `https://example.com/${id}/a` },
    { name: 'b.onnx', bytes: 4, url: `https://example.com/${id}/b` },
  ],
});

// Every piece of audio is one sentence, so its words are its length.
const heard: Engine = {
  detector: () => {
    const waiting: Float32Array[] = [];
    return {
      accept: (samples) => waiting.push(samples),
      ready: () => waiting.length > 0,
      take: () => waiting.shift()!,
      flush: () => {},
    };
  },
  transcribe: async (_model, _folder, samples) => `[${samples.length}]`,
};

const bytes = (n: number, status = 200) => new Response(new Uint8Array(n), { status });

function open(fetched: (url: string) => Promise<Response>) {
  const dir = folder();
  let chosen = '';
  const voice = openVoice({
    dir,
    picked: () => chosen,
    pick: (id) => (chosen = id),
    engine: heard,
    download: (async (url: string | URL | Request) => fetched(String(url))) as typeof fetch,
    catalog: [model('small'), model('other')],
  });
  return { voice, dir, picked: () => chosen };
}

test('a model only counts as downloaded when every file is there at its size', async () => {
  const { voice, dir } = open(async () => bytes(4));
  expect(voice.models()).toMatchObject({ installed: [], downloading: {}, picked: '' });

  voice.download('small');
  // The listing answers at once; the files arrive in the background.
  await new Promise((r) => setTimeout(r, 50));
  expect(voice.models()).toMatchObject({ installed: ['small'], downloading: {}, picked: 'small' });
  const files = readdirSync(join(dir, 'small')).sort();
  expect(files).toEqual(['a.onnx', 'b.onnx']);
  expect(statSync(join(dir, 'small', 'a.onnx')).size).toBe(4);
});

test('a file of the wrong size, or a half written one, leaves the model not downloaded', async () => {
  const { voice, dir } = open(async () => bytes(3));
  voice.download('small');
  await new Promise((r) => setTimeout(r, 50));
  expect(voice.models().installed).toEqual([]);
  expect(voice.models().downloading).toEqual({});

  // A real model whose file is a different build is not taken as it is.
  mkdirSync(join(dir, 'other'), { recursive: true });
  writeFileSync(join(dir, 'other', 'a.onnx'), new Uint8Array(4));
  writeFileSync(join(dir, 'other', 'b.onnx'), new Uint8Array(1000));
  expect(voice.models().installed).toEqual([]);
});

test('a download that fails part way is not left looking installed', async () => {
  let asked = 0;
  const { voice } = open(async () => {
    asked++;
    return asked === 1 ? bytes(4) : bytes(4, 500);
  });
  voice.download('small');
  await new Promise((r) => setTimeout(r, 80));
  expect(voice.models()).toMatchObject({ installed: [], downloading: {} });
});

test('only a downloaded model is picked, and the pick is kept', async () => {
  const kept = open(async () => bytes(4));
  const { voice } = kept;
  expect(voice.pick('small').picked).toBe('');
  voice.pick('nowhere');
  voice.download('small');
  await new Promise((r) => setTimeout(r, 50));
  voice.pick('small');
  expect(voice.models().picked).toBe('small');
  expect(kept.picked()).toBe('small');
  // A model that is removed cannot stay picked.
  voice.remove('small');
  expect(voice.models()).toMatchObject({ installed: [], picked: '' });
});

test('a take needs a downloaded model, and a download is not started twice', async () => {
  const { voice } = open(async () => bytes(4));
  expect(() => voice.start()).toThrow('Download a speech model in Settings first.');
  let calls = 0;
  const { voice: again } = open(async () => (calls++, bytes(4)));
  again.download('small');
  again.download('small');
  await new Promise((r) => setTimeout(r, 50));
  expect(calls).toBe(2);
});

test('each piece of speech comes back with the words said so far', async () => {
  const { voice } = open(async () => bytes(4));
  voice.download('small');
  await new Promise((r) => setTimeout(r, 50));
  const take = voice.start();
  expect(await voice.feed(take.id, new Int16Array(800))).toMatchObject({ text: '[800]' });
  const second = await voice.feed(take.id, new Int16Array(1600));
  expect(second.text).toBe('[800] [1600]');
  expect(await voice.stop(take.id)).toBe('[800] [1600]');
  // A take that stopped is gone.
  await expect(voice.feed(take.id, new Int16Array(800))).rejects.toThrow('That take has ended.');
});

test('a cancelled take is dropped and its words never come back', async () => {
  const { voice } = open(async () => bytes(4));
  voice.download('small');
  await new Promise((r) => setTimeout(r, 50));
  const take = voice.start();
  await voice.feed(take.id, new Int16Array(800));
  voice.cancel(take.id);
  await expect(voice.stop(take.id)).rejects.toThrow('That take has ended.');
});

test('a take stops on its own once it reaches the limit', async () => {
  const { voice } = open(async () => bytes(4));
  voice.download('small');
  await new Promise((r) => setTimeout(r, 50));
  const take = voice.start();
  const pieces = (VOICE_MAX_MS * 16000) / 1000 / 32000;
  let last = await voice.feed(take.id, new Int16Array(32000));
  for (let i = 1; i < pieces && !last.over; i++) last = await voice.feed(take.id, new Int16Array(32000));
  expect(last.over).toBe(true);
  // Anything after that is refused, with the words it already has.
  expect((await voice.feed(take.id, new Int16Array(32000))).over).toBe(true);
});

process.on('exit', () => clean.forEach((done) => done()));
