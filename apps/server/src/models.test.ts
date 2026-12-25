import { type Models, type Providers } from '@acobot/shared';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vite-plus/test';
import * as claude from './claude.ts';
import { openDb, setSetting } from './db.ts';
import { rulesOf } from './runner.ts';
import MODELS from './fixtures/models.json' with { type: 'json' };
import PROVIDERS from './fixtures/providers.json' with { type: 'json' };
import { WORK, MODEL, DEFAULT_MODEL, fakeOpencode, closers, boot, browser, until } from './fixtures/harness.ts';

test('the model list has every provider with a key except hidden ones, plus free OpenCode models, and new chats start on the default', async () => {
  const { base } = await boot(fakeOpencode('chat').oc);
  const { models, default: fallback } = (await (await fetch(base + '/api/models')).json()) as Models;
  // OpenCode's free ones. Some OpenAI image models also claim a cost of 0, and must not show up: OpenAI starts hidden.
  const free = MODELS.list.filter((m) => m.providerID === 'opencode' && m.cost.every((c) => !c.input && !c.output));
  const rest = MODELS.list.filter((m) => !['opencode', 'openai'].includes(m.providerID));
  expect(models.length).toBe(free.length + rest.length);
  expect(models.some((m) => m.id.startsWith('openai/'))).toBe(false);
  // By provider name, free last.
  expect([...new Set(models.map((m) => m.group))]).toEqual([
    'DeepSeek',
    'Experiential Labs',
    'OpenCode Go',
    'OpenScale',
    'Refuseless',
    'Free',
  ]);
  // DeepSeek's own API, with the levels and the 1M window its API reports.
  expect(models.find((m) => m.id === 'deepseek/deepseek-v4-pro')).toEqual({
    id: 'deepseek/deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    group: 'DeepSeek',
    levels: ['none', 'low', 'high', 'max'],
    context: 1_048_576,
  });
  // From OpenCode's catalog, with the levels Refuseless's own API lists.
  expect(models.find((m) => m.id === 'refuseless/glm-5.3-abliterated')).toEqual({
    id: 'refuseless/glm-5.3-abliterated',
    name: 'GLM 5.3 Abliterated',
    group: 'Refuseless',
    levels: ['low', 'high', 'max'],
    context: 1_048_576,
  });
  expect(models.find((m) => m.id === 'explabs/glm-5.3-uncensored')).toEqual({
    id: 'explabs/glm-5.3-uncensored',
    name: 'glm-5.3-uncensored',
    group: 'Experiential Labs',
    levels: ['low', 'medium', 'high'],
    context: 1_048_576,
  });
  expect(models.find((m) => m.id === 'opencode/big-pickle')).toEqual({
    id: 'opencode/big-pickle',
    name: 'Big Pickle',
    group: 'Free',
    levels: [],
    context: 200_000,
  });
  // Levels are the model's own, cheapest first, and not every model has them.
  expect(models.find((m) => m.id === 'opencode-go/glm-5.3')?.levels).toEqual(['low', 'high', 'max']);
  expect(models.find((m) => m.id === 'opencode-go/kimi-k3')?.levels).toEqual(['max']);
  // The bar under the last message needs how much each model keeps in view, which every model of the catalog has.
  expect(models.every((m) => m.context > 0)).toBe(true);
  expect(models.find((m) => m.id === MODEL)?.context).toBe(1_048_576);
  expect(fallback).toBe(DEFAULT_MODEL);
});

test('settings list the providers in use and the catalog ones a key can be added for, and never a key', async () => {
  const { base } = await boot(fakeOpencode('chat').oc);
  const res = await fetch(base + '/api/providers');
  const text = await res.text();
  expect(text).not.toContain('sk-secret');
  expect(text).not.toContain('sk-saved');
  const { connected, catalog } = JSON.parse(text) as Providers;
  // Free OpenCode models count; paid ones need OpenCode credits and do not.
  const free = MODELS.list.filter((m) => m.providerID === 'opencode' && m.cost.every((c) => !c.input && !c.output));
  const keyed = { key: true, hidden: false };
  expect(connected).toEqual([
    { id: 'deepseek', name: 'DeepSeek', models: 2, ...keyed, removable: true },
    // Its key is written into OpenCode's config, so only that config can remove it.
    { id: 'explabs', name: 'Experiential Labs', models: 5, ...keyed, removable: false },
    { id: 'openai', name: 'OpenAI', models: 71, key: true, hidden: true, removable: true },
    { id: 'opencode', name: 'OpenCode', models: free.length, ...keyed, removable: false },
    { id: 'opencode-go', name: 'OpenCode Go', models: 31, ...keyed, removable: true },
    // Written into OpenCode's config without a key.
    { id: 'openscale', name: 'OpenScale', models: 6, key: false, hidden: false, removable: false },
    { id: 'refuseless', name: 'Refuseless', models: 5, ...keyed, removable: true },
  ]);
  // The catalog leaves out providers in use and ones that ask more than a key.
  expect(catalog.find((p) => p.id === 'openrouter')).toEqual({ id: 'openrouter', name: 'OpenRouter' });
  expect(catalog.some((p) => connected.some((c) => c.id === p.id))).toBe(false);
  const asksMore = PROVIDERS.integrations.filter((i) => i.methods.every((m) => m.type !== 'key' || 'form' in m));
  expect(asksMore.length).toBeGreaterThan(0);
  expect(catalog.some((p) => asksMore.some((i) => i.id === p.id))).toBe(false);
});

test('models sharing an upstream modelID keep distinct picker ids and Fast can be selected', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  await post('/api/providers/openai', { hidden: false });
  const { models } = (await (await fetch(base + '/api/models')).json()) as Models;
  // The recorded OpenAI catalog has Fast, Pro and Flex entries sharing the base modelID.
  expect(new Set(models.map((m) => m.id)).size).toBe(models.length);
  for (const m of MODELS.list.filter((m) => m.providerID === 'openai')) {
    expect(models.find((listed) => listed.id === `openai/${m.id}`)?.name).toBe(m.name);
  }
  const fast = 'openai/gpt-6-astra-fast';
  expect((await post('/api/settings', { defaultModel: fast })).body.default).toBe(fast);
  const { body: chat, status } = await post('/api/chats', { text: 'hi', files: [], access: 'ask' });
  expect(status).toBe(200);
  expect(chat.model).toBe(fast);
  expect(fake.calls.create[0].model).toEqual({ providerID: 'openai', id: 'gpt-6-astra-fast' });
  await post(`/api/chats/${chat.id}/model`, { model: 'openai/gpt-6-astra' });
  await post(`/api/chats/${chat.id}/model`, { model: fast });
  expect(fake.calls.switchModel.at(-1).model).toEqual({ providerID: 'openai', id: 'gpt-6-astra-fast' });
});

test('OpenCode default uses the catalog entry id, not the upstream modelID', async () => {
  const fast = MODELS.list.find((m) => m.id === 'gpt-6-astra-fast')!;
  const fake = fakeOpencode('chat', fast);
  const { base, post } = await boot(fake.oc);
  await post('/api/providers/openai', { hidden: false });
  const models = (await (await fetch(base + '/api/models')).json()) as Models;
  expect(models.default).toBe('openai/gpt-6-astra-fast');
});

test('a key added in settings is saved in OpenCode, for a catalog provider or one from its config, and removing a provider removes only the keys acobot can', async () => {
  const fake = fakeOpencode('chat');
  const { post } = await boot(fake.oc);
  expect((await post('/api/providers/openrouter', { key: '  sk-or-new  ' })).status).toBe(200);
  await post('/api/providers/openscale', { key: 'sk-os' });
  expect(fake.calls.createCredential).toEqual([
    { integrationID: 'openrouter', value: { type: 'key', key: 'sk-or-new' } },
    { integrationID: 'openscale', value: { type: 'key', key: 'sk-os' } },
  ]);
  expect((await post('/api/providers/openrouter', { key: ' ' })).status).toBe(400);
  // OpenCode Go has two keys from its login; both go.
  await post('/api/providers/opencode-go/delete', {});
  const go = PROVIDERS.credentials.filter((c) => c.integrationID === 'opencode-go');
  expect(go).toHaveLength(2);
  expect(fake.calls.removeCredential).toEqual(go.map((c) => ({ credentialID: c.id })));
  // A provider from OpenCode's config has no keys acobot can remove.
  await post('/api/providers/explabs/delete', {});
  expect(fake.calls.removeCredential).toHaveLength(go.length);
});

test('a hidden provider leaves the picker and can be shown again; OpenAI starts hidden', async () => {
  const { base, post } = await boot(fakeOpencode('chat').oc);
  const groups = async () =>
    new Set(((await (await fetch(base + '/api/models')).json()) as Models).models.map((m) => m.group));
  const hide = await post('/api/providers/refuseless', { hidden: true });
  expect(hide.body.connected.find((p: any) => p.id === 'refuseless').hidden).toBe(true);
  expect((await groups()).has('Refuseless')).toBe(false);
  await post('/api/providers/openai', { hidden: false });
  expect((await groups()).has('OpenAI')).toBe(true);
  await post('/api/providers/refuseless', { hidden: false });
  expect((await groups()).has('Refuseless')).toBe(true);
  // A chat cannot start on a hidden model.
  await post('/api/providers/openai', { hidden: true });
  expect((await post('/api/chats', { text: 'hi', files: [], access: 'ask', model: 'openai/gpt-6-sol' })).status).toBe(
    400,
  );
});

test('the default model is saved in settings, and only a model from the list can be picked', async () => {
  const fake = fakeOpencode('chat');
  const { base, post, db } = await boot(fake.oc);
  const res = await post('/api/settings', { defaultModel: 'opencode/big-pickle' });
  expect(res.body.default).toBe('opencode/big-pickle');
  expect(((await (await fetch(base + '/api/models')).json()) as Models).default).toBe('opencode/big-pickle');
  expect((await post('/api/settings', { defaultModel: 'openai/gpt-6-sol' })).status).toBe(400);
  const openai = { text: 'hi', files: [], access: 'ask', model: 'openai/gpt-6-sol' };
  expect((await post('/api/chats', openai)).status).toBe(400);
  // Without a model a chat starts on the default.
  const plain = await post('/api/chats', { text: 'hi', files: [], access: 'ask' });
  expect(plain.body.model).toBe('opencode/big-pickle');
  expect(fake.calls.create[0].model).toEqual({ providerID: 'opencode', id: 'big-pickle' });
  // A saved default that is no longer offered falls back to OpenCode's own.
  setSetting(db, 'defaultModel', 'opencode/gone-free');
  expect(((await (await fetch(base + '/api/models')).json()) as Models).default).toBe(DEFAULT_MODEL);
});

test('new chats use the global harness after restart, with independent model defaults and temporary fallback', async () => {
  const dir = mkdtempSync(WORK + '-');
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'settings.db');
  const first = await boot(fakeOpencode('chat').oc, openDb(file));
  const path = '/api/settings/harness';
  const read = async (base: string, url = path) => (await fetch(base + url)).json();
  expect(await read(first.base)).toEqual({ engine: 'opencode' });
  await first.post('/api/settings', { defaultModel: MODEL });
  const discover = vi.spyOn(claude, 'discoverClaude').mockResolvedValue({
    commands: [],
    models: ['sonnet', 'haiku'].map((id) => ({ id, name: id, group: 'Claude Code', levels: [], context: 200000 })),
  });
  await first.post('/api/settings', { engine: 'claude', defaultModel: 'haiku' });
  expect((await first.post(path, { engine: 'claude' })).status).toBe(200);
  expect((await first.post(path, { engine: 'unknown' })).status).toBe(400);
  first.server.close();
  const { base, post } = await boot(fakeOpencode('chat').oc, openDb(file));
  const auto = '/api/models?engine=default';
  expect(await read(base, auto)).toMatchObject({ engine: 'claude', default: 'haiku' });
  const manual = await post('/api/chats', { text: 'hi', engine: 'opencode' });
  expect(manual.body).toMatchObject({ engine: 'opencode', model: MODEL });
  discover.mockRejectedValue(new Error('offline'));
  expect(await read(base, auto)).toMatchObject({ engine: 'opencode', default: MODEL });
  expect((await post('/api/chats', { text: 'hi' })).body).toMatchObject({ engine: 'opencode', model: MODEL });
  expect(await read(base)).toEqual({ engine: 'claude' });
  discover.mockRestore();
});

test('the default access is saved in settings, and a chat without one starts on it', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const models = async () => (await (await fetch(base + '/api/models')).json()) as Models;
  // Ask first until changed.
  expect((await models()).defaultAccess).toBe('ask');
  const res = await post('/api/settings', { defaultAccess: 'full' });
  expect(res.body.defaultAccess).toBe('full');
  // Saving one default leaves the other alone.
  expect(res.body.default).toBe(DEFAULT_MODEL);
  expect((await models()).defaultAccess).toBe('full');
  expect((await post('/api/settings', { defaultAccess: 'root' })).status).toBe(400);
  const plain = await post('/api/chats', { text: 'hi', files: [], model: MODEL });
  expect(plain.body.access).toBe('full');
  expect(fake.calls.create[0].permissions).toEqual(rulesOf('full', '.acobot/bots/acobot/MEMORY.md'));
  // An access sent with the chat is used instead, so a bad one is refused.
  expect((await post('/api/chats', { text: 'hi', files: [], access: 'root' })).status).toBe(400);
});

test('a new chat uses the model picked for it, and switching later tells OpenCode and says so in the chat', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const body = { text: 'hi', files: [], access: 'ask', model: 'opencode/big-pickle' };
  const { body: chat } = await post('/api/chats', body);
  expect(chat.model).toBe('opencode/big-pickle');
  expect(fake.calls.create[0].model).toEqual({ providerID: 'opencode', id: 'big-pickle' });
  await b.open(chat.id);
  const res = await post(`/api/chats/${chat.id}/model`, { model: 'opencode-go/glm-5.3' });
  expect(res.body.model).toBe('opencode-go/glm-5.3');
  expect(fake.calls.switchModel[0]).toEqual({
    sessionID: fake.sessionId(),
    model: { providerID: 'opencode-go', id: 'glm-5.3' },
  });
  await until(() => b.chats.get(chat.id)?.model === 'opencode-go/glm-5.3');
  await until(() => [...b.items.values()].some((i) => i.kind === 'notice' && i.text === 'Switched to GLM-5.3'));
  expect((await post(`/api/chats/${chat.id}/model`, { model: 'openai/gpt-6-sol' })).status).toBe(400);
  expect((await post('/api/chats/nope/model', { model: 'opencode-go/glm-5.3' })).status).toBe(404);
});

test('a new chat starts on a reasoning level its model has, and only such a level can be picked', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  // The level goes to OpenCode, stays on the chat, and reaches browsers.
  const { body: chat } = await post('/api/chats', {
    text: 'hi',
    files: [],
    access: 'ask',
    model: 'opencode-go/glm-5.3',
    reasoning: 'high',
  });
  expect(chat.reasoning).toBe('high');
  expect(fake.calls.create[0].model).toEqual({ providerID: 'opencode-go', id: 'glm-5.3', variant: 'high' });
  await until(() => b.chats.get(chat.id)?.reasoning === 'high');
  // Without one the model's own default is used.
  const other = fakeOpencode('chat');
  const { post: post2 } = await boot(other.oc);
  const { body: plain } = await post2('/api/chats', { text: 'hi', files: [], access: 'ask', model: MODEL });
  expect(plain.reasoning).toBe('');
  expect(other.calls.create[0].model).toEqual({ providerID: 'opencode-go', id: 'kimi-k3.1-pro' });
  // A level the model does not have, or any level for a model without them, is refused.
  const bad = { text: 'hi', files: [], access: 'ask', model: 'opencode-go/glm-5.3', reasoning: 'medium' };
  expect((await post('/api/chats', bad)).status).toBe(400);
  expect((await post('/api/chats', { ...bad, model: 'opencode/big-pickle', reasoning: 'high' })).status).toBe(400);
});

test('a chat can switch its reasoning level, and the transcript says so', async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', {
    text: 'hi',
    files: [],
    access: 'ask',
    model: 'opencode-go/glm-5.3',
    reasoning: 'low',
  });
  await b.open(chat.id);
  const res = await post(`/api/chats/${chat.id}/reasoning`, { reasoning: 'max' });
  expect(res.body).toMatchObject({ model: 'opencode-go/glm-5.3', reasoning: 'max' });
  expect(fake.calls.switchModel[0]).toEqual({
    sessionID: fake.sessionId(),
    model: { providerID: 'opencode-go', id: 'glm-5.3', variant: 'max' },
  });
  await until(() => b.chats.get(chat.id)?.reasoning === 'max');
  await until(() => [...b.items.values()].some((i) => i.kind === 'notice' && i.text === 'Reasoning: Max'));
  // Back to the model's own default: no variant is sent at all.
  const cleared = await post(`/api/chats/${chat.id}/reasoning`, { reasoning: '' });
  expect(cleared.body.reasoning).toBe('');
  expect(fake.calls.switchModel[1]).toEqual({
    sessionID: fake.sessionId(),
    model: { providerID: 'opencode-go', id: 'glm-5.3' },
  });
  await until(() => [...b.items.values()].some((i) => i.kind === 'notice' && i.text === 'Reasoning: Default'));
  // Only a level of the chat's own model is allowed.
  expect((await post(`/api/chats/${chat.id}/reasoning`, { reasoning: 'medium' })).status).toBe(400);
  expect((await post(`/api/chats/${chat.id}/reasoning`, { reasoning: 3 })).status).toBe(400);
  expect((await post('/api/chats/nope/reasoning', { reasoning: 'high' })).status).toBe(404);
});

test('switching model keeps a reasoning level the new model has, and drops one it does not', async () => {
  const fake = fakeOpencode('chat');
  const { post } = await boot(fake.oc);
  const { body: chat } = await post('/api/chats', {
    text: 'hi',
    files: [],
    access: 'ask',
    model: 'opencode-go/gemini-4-argon',
    reasoning: 'medium',
  });
  // Flint 40B Free has medium too.
  const kept = await post(`/api/chats/${chat.id}/model`, { model: 'opencode/flint-40b-free' });
  expect(kept.body).toMatchObject({ model: 'opencode/flint-40b-free', reasoning: 'medium' });
  expect(fake.calls.switchModel[0].model).toEqual({ providerID: 'opencode', id: 'flint-40b-free', variant: 'medium' });
  // Kimi K3 has only max, so the level goes back to the model's own default.
  const dropped = await post(`/api/chats/${chat.id}/model`, { model: 'opencode-go/kimi-k3' });
  expect(dropped.body).toMatchObject({ model: 'opencode-go/kimi-k3', reasoning: '' });
  expect(fake.calls.switchModel[1].model).toEqual({ providerID: 'opencode-go', id: 'kimi-k3' });
});
