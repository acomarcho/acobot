// Loading a speech model: it is shared by the takes that wait for it, and only the current one is kept. The
// recognizer is a fake that loads when the test says so.
import sherpa, { type OfflineRecognizer } from 'sherpa-onnx-node';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';
import { MODELS, openVoice, sherpaEngine } from './voice.ts';

const [model] = MODELS;
const say = () => sherpaEngine.transcribe(model, 'nowhere', new Float32Array(1));
const recognizer = (text: string) => ({
  createStream: () => ({ acceptWaveform: () => {} }),
  decodeAsync: async () => {},
  getResult: () => ({ text }),
});

// Every load asked for, in order, waiting to be finished or failed.
let loads: { resolve: (made: OfflineRecognizer) => void; reject: (err: Error) => void }[] = [];
// Nothing is in this folder, so removing a model only forgets what is loaded.
const voice = openVoice({ dir: '/nowhere', picked: () => '', pick: () => {} });

beforeEach(() => {
  loads = [];
  vi.spyOn(sherpa.OfflineRecognizer, 'createAsync').mockImplementation(
    () => new Promise((resolve, reject) => loads.push({ resolve, reject })),
  );
});
afterEach(() => {
  voice.remove(model.id);
  vi.restoreAllMocks();
});

test('two sentences that need the model at once share one load', async () => {
  const both = Promise.all([say(), say()]);
  loads[0].resolve(recognizer('hello'));
  expect(await both).toEqual(['hello', 'hello']);
  expect(await say()).toBe('hello');
  expect(loads).toHaveLength(1);
});

test('a load that failed is tried again by the next sentence', async () => {
  const first = say();
  loads[0].reject(new Error('no memory'));
  await expect(first).rejects.toThrow('no memory');
  const second = say();
  loads[1].resolve(recognizer('hello'));
  expect(await second).toBe('hello');
});

test('a model removed while it loads is not kept once it has loaded', async () => {
  const first = say();
  voice.remove(model.id);
  loads[0].resolve(recognizer('old'));
  // The sentence that was waiting still gets its words.
  expect(await first).toBe('old');
  const second = say();
  loads[1].resolve(recognizer('new'));
  expect(await second).toBe('new');
});

test('a load that fails after the model was removed leaves the newer load alone', async () => {
  const first = say();
  voice.remove(model.id);
  const second = say();
  loads[0].reject(new Error('files are gone'));
  await expect(first).rejects.toThrow('files are gone');
  loads[1].resolve(recognizer('new'));
  expect(await second).toBe('new');
  expect(await say()).toBe('new');
  expect(loads).toHaveLength(2);
});
