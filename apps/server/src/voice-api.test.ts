import { type VoiceModels } from '@acobot/shared';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import { WORK, fakeOpencode, closers, boot, voiceWith, until } from './fixtures/harness.ts';

test('dictation offers its models with their sizes, and a take waits for one to be downloaded', async () => {
  const { base, post } = await boot(fakeOpencode('chat').oc);
  const res = await fetch(`${base}/api/voice/models`);
  const models = (await res.json()) as VoiceModels;
  expect(models.models.map((m) => m.id)).toEqual(['parakeet-v3', 'sense-voice', 'whisper-base-en']);
  expect(models).toMatchObject({ installed: [], downloading: {}, failed: {}, picked: '' });
  // The size is there before anything is downloaded, so a big one is a choice and not a surprise.
  expect(models.models[0].bytes).toBeGreaterThan(600 * 1024 * 1024);

  const take = await post('/api/voice', {});
  expect(take.status).toBe(409);
  expect(take.body.error).toBe('Download a speech model in Settings first.');

  const pick = await post('/api/voice/model', { id: 'parakeet-v3' });
  expect(pick.status).toBe(409);

  const nowhere = await post('/api/voice/models/nowhere', {});
  expect(nowhere.status).toBe(404);
});

test('a model downloaded from Settings is used for dictation, and can be removed again', async () => {
  const dir = mkdtempSync(join(WORK + '-voice-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const { base, post } = await boot(fakeOpencode('chat').oc, undefined, true, voiceWith(dir));
  const started = await post('/api/voice/models/tiny', {});
  expect(started.status).toBe(200);
  await until(async () => ((await (await fetch(`${base}/api/voice/models`)).json()) as VoiceModels).installed.length);
  const listed = (await (await fetch(`${base}/api/voice/models`)).json()) as VoiceModels;
  expect(listed).toMatchObject({ installed: ['tiny'], picked: 'tiny' });

  // A take starts with the model that is on disk, and only that model's words come back.
  const take = await post('/api/voice', {});
  expect(take.status).toBe(200);
  const fed = await fetch(`${base}/api/voice/${take.body.id}`, { method: 'POST', body: new Int16Array(800) });
  expect(fed.status).toBe(200);
  expect(((await fed.json()) as { text: string }).text).toBe('hello');
  // Half a sample is not 16 bit audio.
  const odd = await fetch(`${base}/api/voice/${take.body.id}`, { method: 'POST', body: new Uint8Array(3) });
  expect(odd.status).toBe(400);

  const removed = await post('/api/voice/models/tiny/delete', {});
  expect(removed.body).toMatchObject({ installed: [], picked: '' });
  expect((await post('/api/voice', {})).status).toBe(409);
});
