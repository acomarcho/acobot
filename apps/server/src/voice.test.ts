// Voice input: the model list, its download, and takes that turn speech into words. The engine and the network are
// fakes here, so no test downloads a real model or hears anything.
import { VOICE_MAX_MS } from '@acobot/shared';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sherpa from 'sherpa-onnx-node';
import { expect, test, vi } from 'vite-plus/test';
import { MODELS, openVoice, sherpaEngine, VAD, type Engine, type Model } from './voice.ts';

test('a late speech boundary keeps the first word without repeating the previous phrase', () => {
  const detector = sherpaEngine.detector(MODELS[0], '');
  const audio = Float32Array.from({ length: 28000 }, (_, i) => i / 28000);
  // Simulate the detector marking speech in the middle of a phone upload.
  const front = vi
    .spyOn(sherpa.Vad.prototype, 'front')
    .mockReturnValueOnce({ start: 9500, samples: audio.slice(9500, 16000) })
    .mockReturnValueOnce({ start: 22000, samples: audio.slice(22000) });
  const pop = vi.spyOn(sherpa.Vad.prototype, 'pop').mockImplementation(() => {});
  try {
    for (let at = 0; at < audio.length; at += 4000) detector.accept(audio.slice(at, at + 4000));
    expect(detector.take()).toEqual(audio.slice(1500, 16000));
    expect(detector.take()).toEqual(audio.slice(16000));
  } finally {
    front.mockRestore();
    pop.mockRestore();
  }
});

const WORK = join(tmpdir(), 'acobot-voice-');
const clean: (() => void)[] = [];
const folder = () => {
  const dir = mkdtempSync(join(WORK + '-'));
  clean.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// Two files, 4 bytes each, so a download in a test is instant. Each file is on two sites, like the real ones.
const model = (id: string): Model => ({
  id,
  name: id,
  bytes: 8,
  languages: 'one',
  kind: 'parakeet',
  folder: id,
  files: ['a', 'b'].map((name) => ({
    name: `${name}.onnx`,
    bytes: 4,
    urls: [`https://first.example/${id}/${name}`, `https://second.example/${id}/${name}`],
  })),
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
  expect(voice.models()).toMatchObject({ installed: [], downloading: {}, failed: {}, picked: '' });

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

test('a file the first site refuses or sends wrong comes from the next site', async () => {
  const asked: string[] = [];
  const { voice, dir } = open(async (url) => {
    asked.push(url);
    // The first site refuses one file, like Hugging Face did with the voice detector, and cuts the other one short.
    if (url === 'https://first.example/small/a') return new Response('Unauthorized', { status: 401 });
    if (url === 'https://first.example/small/b') return bytes(3);
    return bytes(4);
  });
  voice.download('small');
  await new Promise((r) => setTimeout(r, 80));
  expect(voice.models()).toMatchObject({ installed: ['small'], downloading: {}, failed: {} });
  expect(asked).toEqual([
    'https://first.example/small/a',
    'https://second.example/small/a',
    'https://first.example/small/b',
    'https://second.example/small/b',
  ]);
  expect(readdirSync(join(dir, 'small')).sort()).toEqual(['a.onnx', 'b.onnx']);
});

test('a download no site can give says why, in the listing and the log, until it is tried again', async () => {
  const logged: unknown[][] = [];
  const log = console.error;
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    let down = true;
    const { voice } = open(async (url) => {
      if (!down) return bytes(4);
      if (url.startsWith('https://first.example')) return new Response('Unauthorized', { status: 401 });
      throw new TypeError('fetch failed');
    });
    voice.download('small');
    await new Promise((r) => setTimeout(r, 80));
    const why = voice.models().failed.small;
    expect(why).toContain('a.onnx');
    expect(why).toContain('401');
    expect(why).toContain('fetch failed');
    expect(voice.models()).toMatchObject({ installed: [], downloading: {} });
    expect(logged.flat().join(' ')).toContain(why);

    // Trying again clears the reason, and a download that works leaves none behind.
    down = false;
    expect(voice.download('small').failed).toEqual({});
    await new Promise((r) => setTimeout(r, 80));
    expect(voice.models()).toMatchObject({ installed: ['small'], failed: {} });
  } finally {
    console.error = log;
  }
});

test('a file already there at its size is not downloaded again', async () => {
  const asked: string[] = [];
  const { voice, dir } = open(async (url) => (asked.push(url), bytes(4)));
  mkdirSync(join(dir, 'small'), { recursive: true });
  writeFileSync(join(dir, 'small', 'a.onnx'), new Uint8Array(4));
  voice.download('small');
  await new Promise((r) => setTimeout(r, 50));
  expect(voice.models().installed).toEqual(['small']);
  expect(asked).toEqual(['https://first.example/small/b']);
});

test('the voice detector comes with acobot, and every model file has a second site', () => {
  expect(statSync(VAD.path).size).toBe(VAD.bytes);
  for (const m of MODELS) {
    expect(m.files.map((f) => f.name)).not.toContain('silero_vad.onnx');
    for (const f of m.files) expect(f.urls.length).toBeGreaterThan(1);
  }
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
