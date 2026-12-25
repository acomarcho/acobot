// A speech model with the right file sizes but broken content, in the real speech engine.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vite-plus/test';
import { MODELS, openVoice, sherpaEngine, type Engine } from './voice.ts';

function open(transcribe: Engine['transcribe']) {
  const dir = mkdtempSync(join(tmpdir(), 'acobot-voice-model-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const model = { ...MODELS[0], files: MODELS[0].files.map((file) => ({ ...file, bytes: 7 })) };
  mkdirSync(join(dir, model.folder));
  for (const file of model.files) writeFileSync(join(dir, model.folder, file.name), 'garbage');
  // Every piece is a sentence.
  const detector = () => {
    const waiting: Float32Array[] = [];
    return {
      accept: (samples: Float32Array) => void waiting.push(samples),
      ready: () => waiting.length > 0,
      take: () => waiting.shift()!,
      flush: () => {},
    };
  };
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const engine = { detector, transcribe };
  return { log, voice: openVoice({ dir, catalog: [model], picked: () => model.id, pick: () => {}, engine }) };
}

test('a model that cannot be loaded says so instead of hearing nothing', async () => {
  const { voice, log } = open(sherpaEngine.transcribe);
  const { id } = voice.start();
  const message = `${MODELS[0].name} could not be loaded. Remove it in Settings and download it again.`;
  await expect(voice.feed(id, new Int16Array(16000))).rejects.toThrow(message);
  await expect(voice.stop(id)).rejects.toThrow(message);
  await expect(voice.stop(id)).rejects.toThrow('That take has ended.');
  expect(log).toHaveBeenCalledWith(`Dictation: ${message}`);
});

test('one sentence that cannot be decoded is logged, and the ones after it still arrive', async () => {
  let asked = 0;
  const { voice, log } = open(async () => {
    if (!asked++) throw new Error('bad sound');
    return 'heard';
  });
  const { id } = voice.start();
  expect((await voice.feed(id, new Int16Array(800))).text).toBe('');
  expect((await voice.feed(id, new Int16Array(800))).text).toBe('heard');
  expect(log).toHaveBeenCalledWith('Dictation: bad sound');
});
