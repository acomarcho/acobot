import { type Command } from '@acobot/shared';
import { expect, test } from 'vite-plus/test';
import { openDb } from './db.ts';
import { skillsIn } from './runner.ts';
import { recording } from './fixtures/recording.ts';
import SKILLS from './fixtures/skills.json' with { type: 'json' };
import { MODEL, fakeOpencode, boot, browser, until, kinds } from './fixtures/harness.ts';

test("what / suggests is acobot's commands, then the skills OpenCode finds from home, without their contents", async () => {
  const fake = fakeOpencode('chat');
  const { base, home } = await boot(fake.oc);
  const list = (await (await fetch(base + '/api/commands')).json()) as Command[];
  expect(list.filter((c) => !c.skill).map((c) => c.name)).toEqual(['compact']);
  expect(list.filter((c) => c.skill).map((c) => c.name)).toEqual(
    SKILLS.map((s) => s.id).sort((a, b) => a.localeCompare(b)),
  );
  expect(list.find((c) => c.name === 'concise-mode')).toEqual({
    name: 'concise-mode',
    description: SKILLS.find((s) => s.id === 'concise-mode')!.description,
    skill: true,
  });
  // Asked once right away, so OpenCode has them ready, then for the request.
  expect(fake.calls.skills).toEqual([{ location: { directory: home } }, { location: { directory: home } }]);
});

test('while OpenCode is away, / still suggests the list it last found', async () => {
  const fake = fakeOpencode('chat');
  const { base, server } = await boot(fake.oc);
  const found = (await (await fetch(base + '/api/commands')).json()) as Command[];
  expect(found.map((c) => c.name)).toContain('concise-mode');
  // OpenCode goes away, as it does when it restarts: the runner has nothing to ask.
  server.runner.detach();
  const res = await fetch(base + '/api/commands');
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(found);
});

test('before the skills were ever found, / suggests the command acobot runs itself', async () => {
  // OpenCode is still starting, so nothing has been found yet.
  const { base } = await boot(fakeOpencode('chat').oc, openDb(':memory:'), false);
  const res = await fetch(base + '/api/commands');
  expect(res.status).toBe(200);
  expect((await res.json()) as Command[]).toEqual([{ name: 'compact', description: expect.any(String), skill: false }]);
});

test('a skill added or removed is in the next answer, not a list from before', async () => {
  const fake = fakeOpencode('chat');
  const { base } = await boot(fake.oc);
  await fetch(base + '/api/commands');
  fake.skills([...SKILLS, { id: 'just-added', description: 'Written a moment ago.' }]);
  const added = (await (await fetch(base + '/api/commands')).json()) as Command[];
  expect(added.find((c) => c.name === 'just-added')).toEqual({
    name: 'just-added',
    description: 'Written a moment ago.',
    skill: true,
  });
  fake.skills(SKILLS.filter((s) => s.id !== 'concise-mode'));
  const removed = (await (await fetch(base + '/api/commands')).json()) as Command[];
  expect(removed.map((c) => c.name)).not.toContain('concise-mode');
});

test('a skill picked with /name is loaded by OpenCode for that turn', async () => {
  const fake = fakeOpencode('skill');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const sent = recording('skill').find((line) => line._do === 'prompt');
  const { body: chat } = await post('/api/chats', { text: sent.text, files: [], access: 'full', model: MODEL });
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  // The same as what made a real OpenCode load the skill.
  expect(fake.calls.prompt[0]).toMatchObject({ text: sent.text, skills: sent.skills });
  expect(kinds(b.items)).toEqual(['message', 'message']);
});

test('only a /name that starts a word and names a skill counts, once each', () => {
  const ids = new Set(['concise-mode', 'caveman']);
  const names = (text: string) => skillsIn(text, ids).map((s) => s.mention.text);
  expect(names('/caveman then /concise-mode please, /caveman again')).toEqual(['/caveman', '/concise-mode']);
  expect(skillsIn('be short /caveman', ids)).toEqual([
    { id: 'caveman', mention: { start: 9, end: 17, text: '/caveman' } },
  ]);
  expect(names('line one\n/caveman')).toEqual(['/caveman']);
  for (const text of ['src/caveman', 'see https://x.com/caveman', '/usr/bin', '/caveman, ok', '/nope', 'no slash'])
    expect(names(text), text).toEqual([]);
});

test('/compact on its own sums up the chat instead of sending a message', async () => {
  const fake = fakeOpencode('compact');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const first = recording('compact').find((line) => line._do === 'prompt').text;
  const { body: chat } = await post('/api/chats', { text: first, files: [], access: 'full', model: MODEL });
  await b.open(chat.id);
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect(b.chats.get(chat.id)?.contextUsed).toBe(14877);
  expect((await post(`/api/chats/${chat.id}/messages`, { text: '/compact', files: [] })).status).toBe(200);
  await until(() => kinds(b.items).includes('notice') && b.chats.get(chat.id)?.status === 'idle');
  // The summary replaced what the window held, so the old number means nothing until the next call says.
  expect(b.chats.get(chat.id)?.contextUsed).toBe(null);
  expect(fake.calls.compact).toEqual([{ sessionID: fake.sessionId() }]);
  expect(fake.calls.prompt).toHaveLength(1);
  expect(kinds(b.items)).toEqual(['message', 'message', 'message', 'notice']);
});
