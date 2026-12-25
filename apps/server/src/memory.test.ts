import { type MemorySettings } from '@acobot/shared';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vite-plus/test';
import * as claude from './claude.ts';
import type { Memory } from './bots.ts';
import { DEFAULT_BOT, openDb, setSetting } from './db.ts';
import { rulesOf } from './runner.ts';
import { startServer } from './server.ts';
import { WORK, MODEL, fakeOpencode, closers, boot, until } from './fixtures/harness.ts';

// Made-up memory shaped like a real one: how to work in GLOBAL.md, an area file that points at narrower project files.
const TREE: Memory = {
  'ACME.md':
    '- Acme repositories live under acme-co.\n- For Rocket work, read ROCKET.md.\n- For Anvil work, read ANVIL.md.\n',
  'ANVIL.md': '- Anvil runs on Postgres.\n',
  'GLOBAL.md': '- Use short, plain words.\n- For Acme work, read ACME.md.\n- For personal projects, read HOME.md.\n',
  'HOME.md': '- Personal code is on GitHub.\n',
  'ROCKET.md': '- Rocket ships on Fridays.\n',
};
const writeMemory = (dir: string, memory: Memory) => {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(memory)) writeFileSync(join(dir, name), text);
};
const readMemory = (dir: string): Memory =>
  Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name) => [name, readFileSync(join(dir, name), 'utf8')]),
  );
const reply = (memory: Memory) =>
  Object.entries(memory)
    .map(([name, text]) => `<file name="${name}">\n${text}</file>`)
    .join('\n');

test('daily memory uses the saved model once per day and backs up each changed folder separately', async () => {
  const fake = fakeOpencode('chat');
  const { server, base, post, bots } = await boot(fake.oc);
  const path = '/api/settings/memory';
  const read = () => fetch(base + path).then((r) => r.json());
  expect(await read()).toMatchObject({ on: false, zone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  const schedule = { on: true, engine: 'opencode', model: 'opencode/big-pickle', time: '03:00' };
  expect((await post(path, { ...schedule, time: '24:00' })).status).toBe(400);
  expect((await post(path, { ...schedule, model: 'unknown' })).status).toBe(400);
  const { body } = await post(path, schedule);
  expect(await read()).toMatchObject(schedule);
  expect(new Date(body.nextAt).getHours()).toBe(3);
  await post('/api/bots', { name: 'Empty', prompt: 'Help' });
  const dirs = ['acobot', 'coding-agent'].map((id) => {
    writeMemory(join(bots, id, 'memories'), { 'GLOBAL.md': `${id} twice` });
    return join(bots, id, 'memories');
  });
  const run = vi
    .spyOn(server.runner, 'consolidate')
    .mockImplementation(async (_, __, memory) => ({ 'GLOBAL.md': memory['GLOBAL.md'].replace(' twice', '\n') }));
  await server.memory.tick(body.nextAt - 1);
  expect(run).not.toHaveBeenCalled();
  await server.memory.tick(body.nextAt + 1000);
  await server.memory.tick(body.nextAt + 2000);
  expect(run).toHaveBeenCalledTimes(2);
  for (const dir of dirs) {
    const id = readMemory(dir)['GLOBAL.md'].trim();
    expect(dir).toBe(join(bots, id, 'memories'));
    expect(run).toHaveBeenCalledWith(schedule.engine, schedule.model, { 'GLOBAL.md': `${id} twice` }, []);
    expect(readMemory(dir + '.bak')).toEqual({ 'GLOBAL.md': `${id} twice` });
  }
  // A chat that writes while the model works wins: nothing is saved over it.
  run.mockImplementation(async (_, __, memory) => {
    writeFileSync(join(bots, memory['GLOBAL.md'].trim(), 'memories', 'GLOBAL.md'), 'newer');
    return { ...memory, 'GLOBAL.md': 'stale\n' };
  });
  await server.memory.tick(body.nextAt + 26 * 3600000);
  for (const dir of dirs) expect(readMemory(dir)).toEqual({ 'GLOBAL.md': 'newer' });
  await post(path, { ...schedule, on: false });
  await server.memory.tick(body.nextAt + 50 * 3600000);
  expect(run).toHaveBeenCalledTimes(4);
});

test('daily memory restores the chosen Claude model and continues after a failed cleanup', async ({
  onTestFinished,
}) => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  vi.spyOn(claude, 'discoverClaude').mockResolvedValue({
    commands: [],
    models: ['sonnet', 'haiku'].map((id) => ({ id, name: id, group: 'Claude Code', levels: [], context: 200000 })),
  });
  const generate = vi
    .spyOn(claude, 'claudeText')
    .mockResolvedValueOnce('invalid')
    .mockResolvedValueOnce('<file name="GLOBAL.md">clean</file>');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const fake = fakeOpencode('chat');
  const { post, db } = await boot(fake.oc);
  const path = '/api/settings/memory';
  const schedule = { on: true, engine: 'claude', model: 'haiku', time: '22:45' };
  expect((await post(path, schedule)).status).toBe(200);
  const { base, server, bots } = await boot(fake.oc, db);
  const read = async (query = '') => (await (await fetch(base + path + query)).json()) as MemorySettings;
  const preview = await read('?time=03:00');
  expect(new Date(preview.nextAt).getHours()).toBe(3);
  const saved = await read();
  expect(saved).toMatchObject(schedule);
  const dirs = ['acobot', 'coding-agent'].map((id) => {
    writeMemory(join(bots, id, 'memories'), { 'GLOBAL.md': 'original' });
    return join(bots, id, 'memories');
  });
  await server.memory.tick(saved.nextAt);
  expect(log).toHaveBeenCalledOnce();
  expect(generate.mock.calls.map(([model]) => model)).toEqual(['haiku', 'haiku']);
  expect(dirs.map((dir) => readMemory(dir)['GLOBAL.md']).sort()).toEqual(['clean\n', 'original']);
});

test('consolidation sorts the memory into files and saves them straight away, keeping the old folder', async () => {
  const fake = fakeOpencode('chat');
  const { post, bots, db } = await boot(fake.oc);
  setSetting(db, 'defaultModel', MODEL);
  const path = '/api/bots/acobot/memory';
  const consolidate = () => post(path, { engine: 'opencode' });
  expect((await consolidate()).body).toEqual({ files: [], changed: false });
  expect(fake.calls.generate).toBeUndefined();
  const dir = join(bots, 'acobot', 'memories');
  // Everything in one file, a project fact among the ways of working, and a file nothing points to any more.
  const before: Memory = {
    'GLOBAL.md': '- Prefers short answers.\n- Keep replies brief.\n- Acme repositories live under acme-co.\n',
    'NOTES.md': '- Rocket ships on Fridays.\n',
  };
  writeMemory(dir, before);
  const after: Memory = {
    'ACME.md': '- Repositories live under acme-co.\n- For Rocket work, read ROCKET.md.\n',
    'GLOBAL.md': '- Prefers short answers.\n- For Acme work, read ACME.md.\n',
    'ROCKET.md': '- Ships on Fridays.\n',
  };
  fake.titleReply(reply(after));
  expect((await consolidate()).body).toEqual({ files: ['ACME.md', 'GLOBAL.md', 'ROCKET.md'], changed: true });
  expect(fake.calls.generate).toHaveLength(1);
  expect(fake.calls.generate[0]).toMatchObject({
    prompt: expect.stringContaining('<file name="NOTES.md">\n- Rocket ships on Fridays.\n</file>'),
    model: { providerID: 'opencode-go' },
  });
  expect(fake.calls.generate[0].prompt).toContain('20 lines or fewer');
  expect(fake.calls.create).toBeUndefined();
  expect(readMemory(dir)).toEqual(after);
  expect(readMemory(dir + '.bak')).toEqual(before);
  // The same files again change nothing.
  expect((await consolidate()).body).toEqual({ files: ['ACME.md', 'GLOBAL.md', 'ROCKET.md'], changed: false });
  expect(readMemory(dir + '.bak')).toEqual(before);

  // Replies that break the rules are refused and the files stay as they are.
  const long = Array.from({ length: 21 }, (_, i) => `- Fact ${i}.`).join('\n') + '\n';
  for (const broken of [
    'Please share the file.',
    reply({ 'ACME.md': after['ACME.md'] }),
    reply({ ...after, 'ACME.md': long }),
    reply({ ...after, 'LOST.md': '- Never read.\n' }),
    reply({ 'ACME.md': after['ACME.md'], 'GLOBAL.md': after['GLOBAL.md'] }),
    reply({ ...after, '../GLOBAL.md': '- Outside.\n' }),
    reply(after) + '\n' + reply({ 'GLOBAL.md': '- Twice.\n' }),
  ]) {
    fake.titleReply(broken);
    expect((await consolidate()).status).toBe(502);
    expect(readMemory(dir)).toEqual(after);
  }

  // A chat that writes while the model works wins.
  let finish!: (text: string) => void;
  fake.titleReply(new Promise<string>((resolve) => (finish = resolve)));
  const pending = consolidate();
  await until(() => fake.calls.generate.length === 10);
  writeFileSync(join(dir, 'GLOBAL.md'), after['GLOBAL.md'] + '- Uses Linux.\n');
  finish(reply({ 'GLOBAL.md': '- Prefers short answers.\n' }));
  expect((await pending).status).toBe(409);
  expect(readMemory(dir)['GLOBAL.md']).toBe(after['GLOBAL.md'] + '- Uses Linux.\n');
});

// The consolidation requests among everything the fake model was asked.
const sorts = (fake: ReturnType<typeof fakeOpencode>) =>
  (fake.calls.generate ?? []).filter((call: any) => call.prompt.includes('Reorganize these memory files'));

test('an old MEMORY.md stays out of every chat until it is sorted, through no model, a failure, a restart and late writes', async ({
  onTestFinished,
}) => {
  const fake = fakeOpencode('chat');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const home = mkdtempSync(join(WORK + '-'));
  closers.push(() => rmSync(home, { recursive: true, force: true }));
  const bots = join(home, '.acobot', 'bots');
  const legacy = '- Prefers short answers.\n- Acme repositories live under acme-co.\n- Rocket ships on Fridays.\n';
  const old = join(bots, 'acobot', 'MEMORY.md');
  const done = old + '.migrated';
  mkdirSync(join(bots, 'acobot'), { recursive: true });
  writeFileSync(old, legacy);
  const db = openDb(':memory:');
  setSetting(db, 'defaultModel', MODEL);
  const start = async () => {
    const server = await startServer(0, {
      db,
      home,
      uploads: join(home, 'up'),
      artifacts: join(home, 'art'),
      bots,
      models: join(home, 'm'),
      push: join(home, 'push.json'),
    });
    closers.push(server.close);
    // Claude Code and Codex are not on this machine, so OpenCode is the only way to a model.
    const models = server.runner.models;
    vi.spyOn(server.runner, 'models').mockImplementation((engine = 'opencode') =>
      engine === 'opencode' ? models(engine) : Promise.resolve({ models: [], default: '', defaultAccess: 'ask' }),
    );
    return server;
  };
  const dir = join(bots, 'acobot', 'memories');

  // OpenCode is still starting, so there is no model yet. Nothing moves, also across a restart.
  let server = await start();
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(0);
  expect(existsSync(dir)).toBe(false);
  server.close();
  server = await start();
  server.runner.attach(fake.oc);

  // A chat can start before the sort, with an empty GLOBAL.md and none of the old lines.
  const res = await fetch(`http://127.0.0.1:${server.port}/api/chats`, {
    method: 'POST',
    body: JSON.stringify({ text: 'hi', files: [], access: 'ask', model: MODEL }),
  });
  expect(res.status).toBe(200);
  const brief: string = fake.calls.instructions.find((call) => call.key === 'acobot.bot')!.value;
  expect(brief).toContain('<memory>\n\n</memory>');
  for (const line of legacy.trimEnd().split('\n')) expect(brief).not.toContain(line);

  // The model breaks the rules: nothing is saved and the lines keep waiting.
  fake.titleReply('Please share the file.');
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(1);
  expect(sorts(fake)[0].prompt).toContain(`Sort each one into the files:\n${legacy.trimEnd()}`);
  expect(readMemory(dir)).toEqual({ 'GLOBAL.md': '' });
  expect(existsSync(done)).toBe(false);

  // The next check sorts them. The old file stays as it was.
  const after: Memory = {
    'ACME.md': '- Repositories live under acme-co.\n- For Rocket work, read ROCKET.md.\n',
    'GLOBAL.md': '- Prefers short answers.\n- For Acme work, read ACME.md.\n',
    'ROCKET.md': '- Ships on Fridays.\n',
  };
  fake.titleReply(reply(after));
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(2);
  expect(readMemory(dir)).toEqual(after);
  expect(readFileSync(done, 'utf8')).toBe(legacy);
  expect(readFileSync(old, 'utf8')).toBe(legacy);
  // Once only, also after a restart.
  await server.memory.tick(Date.now());
  server.close();
  server = await start();
  server.runner.attach(fake.oc);
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(2);

  // A chat started before the change writes the old file, maybe with only its new line. Only that line is sorted.
  writeFileSync(old, '- Anvil runs on Postgres.\n');
  const sorted = { ...after, 'ACME.md': after['ACME.md'] + '- Anvil runs on Postgres.\n' };
  fake.titleReply(reply(sorted));
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(3);
  expect(sorts(fake)[2].prompt.split('Sort each one into the files:\n')[1]).toBe('- Anvil runs on Postgres.');
  expect(readMemory(dir)).toEqual(sorted);
  expect(readFileSync(done, 'utf8')).toBe(legacy + '- Anvil runs on Postgres.\n');
  // The whole file written again holds nothing new.
  writeFileSync(old, legacy + '- Anvil runs on Postgres.\n');
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(3);
});

test('a memory file a chat made too long shows only 20 lines in new chats, loses nothing, and is sorted next', async () => {
  const fake = fakeOpencode('chat');
  const { post, bots, db, server } = await boot(fake.oc);
  setSetting(db, 'defaultModel', MODEL);
  const dir = join(bots, 'acobot', 'memories');
  const facts = Array.from({ length: 22 }, (_, i) => `- Preference ${i}.`);
  // 23 lines: a blank line counts too.
  const long = [...facts.slice(0, 10), '', ...facts.slice(10)].join('\n') + '\n';
  writeMemory(dir, { 'GLOBAL.md': long });
  await post('/api/chats', { text: 'hi', files: [], access: 'ask', model: MODEL });
  const brief: string = fake.calls.instructions.find((call) => call.key === 'acobot.bot')!.value;
  expect(brief).toContain(`<memory>\n${long.split('\n').slice(0, 20).join('\n')}\n</memory>`);
  expect(brief).not.toContain('- Preference 19.');
  expect(brief).toContain('GLOBAL.md has 23 lines, more than the 20 shown. Read the rest from the file');
  expect(readMemory(dir)).toEqual({ 'GLOBAL.md': long });

  // A reply with 21 lines, one of them blank, is refused.
  fake.titleReply(reply({ 'GLOBAL.md': [...facts.slice(0, 10), '', ...facts.slice(10, 20)].join('\n') + '\n' }));
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(1);
  expect(readMemory(dir)).toEqual({ 'GLOBAL.md': long });
  // Exactly 20, blank included, is fine.
  const sorted: Memory = {
    'GLOBAL.md':
      [...facts.slice(0, 10), '', ...facts.slice(10, 18), '- For other preferences, read MORE.md.'].join('\n') + '\n',
    'MORE.md': facts.slice(18).join('\n') + '\n',
  };
  fake.titleReply(reply(sorted));
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(2);
  expect(readMemory(dir)).toEqual(sorted);
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(2);
});

test('a file one blank line over the limit is saved tidied, and tidy unchanged files are not swapped again', async () => {
  const fake = fakeOpencode('chat');
  const { post, bots, db, server } = await boot(fake.oc);
  setSetting(db, 'defaultModel', MODEL);
  const dir = join(bots, 'acobot', 'memories');
  const global =
    Array.from({ length: 19 }, (_, i) => `- Preference ${i}.\n`).join('') + '- For Acme work, read ACME.md.\n';
  const acme = '- Acme repositories live under acme-co.\n';
  // 20 lines that each end in a newline, then one more newline: 21 lines. The project file ends the same way.
  const before: Memory = { 'ACME.md': acme + '\n', 'GLOBAL.md': global + '\n' };
  writeMemory(dir, before);
  // The model returns the same lines. Only the blank line at the end is gone.
  fake.titleReply(reply({ 'ACME.md': acme, 'GLOBAL.md': global }));
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(1);
  expect(readMemory(dir)).toEqual({ 'ACME.md': acme, 'GLOBAL.md': global });
  expect(readMemory(dir + '.bak')).toEqual(before);
  // Within the limit now, so the next check leaves it alone.
  await server.memory.tick(Date.now());
  expect(sorts(fake)).toHaveLength(1);
  // The same reply for tidy files changes nothing: no swap, so memories.bak still holds the version from before.
  expect((await post('/api/bots/acobot/memory', { engine: 'opencode' })).body).toEqual({
    files: ['ACME.md', 'GLOBAL.md'],
    changed: false,
  });
  expect(sorts(fake)).toHaveLength(2);
  expect(readMemory(dir + '.bak')).toEqual(before);
});

test('a chat starts with its bot and only GLOBAL.md, and saves memory through save_memory, only its own', async () => {
  const fake = fakeOpencode('chat');
  const { post, bots } = await boot(fake.oc);
  const { body: coder } = await post('/api/bots', { name: 'Coder', prompt: 'You write code.' });
  const memory = join(bots, coder.id, 'memories');
  writeMemory(memory, TREE);

  const { body: chat } = await post('/api/chats', {
    text: 'hi',
    files: [],
    access: 'ask',
    model: MODEL,
    botId: coder.id,
  });
  expect(chat.botId).toBe(coder.id);
  const brief: string = fake.calls.instructions[0].value;
  expect(brief.startsWith('You write code.')).toBe(true);
  expect(brief).toContain(`Your memory is the folder ${memory}.`);
  // How to find the other files, and how to keep them.
  expect(brief).toContain('read that file from the folder before you act');
  expect(brief).toContain('20 lines or fewer');
  // And how to look further back than its memory.
  expect(brief).toContain("acobot's search_chats tool");
  // GLOBAL.md comes last, so the part before it stays the same from chat to chat. The other files are not in it.
  expect(brief.trimEnd().endsWith(`<memory>\n${TREE['GLOBAL.md']}</memory>`)).toBe(true);
  for (const name of ['ACME.md', 'ANVIL.md', 'HOME.md', 'ROCKET.md'])
    expect(brief).not.toContain(TREE[name].split('\n')[0]);
  expect(brief).toContain("acobot's save_memory tool");
  // Ask first, but the bot may write its old single file, which acobot sorts; the folder goes through save_memory.
  expect(fake.calls.create[0].permissions).toEqual(rulesOf('ask', `.acobot/bots/${coder.id}/MEMORY.md`));
  expect(fake.calls.create[0].permissions.at(-1)).toEqual({
    action: 'edit',
    resource: `.acobot/bots/${coder.id}/MEMORY.md`,
    effect: 'allow',
  });

  // save_memory checks the name, the lines to remove and the line limit, blank lines included, before anything is saved.
  const session = fake.sessionId();
  const save = (file: string, remove: string[], add: string[], from = session) =>
    fake.useTool('save_memory', { file, remove, add }, from);
  const facts = (n: number) => Array.from({ length: n }, (_, i) => `- Rocket fact ${i}.`);
  // The file has 1 line; 9 + a blank + 10 more make 21.
  await expect(save('ROCKET.md', [], [...facts(9), '', ...facts(10)])).rejects.toThrow(
    'ROCKET.md would have 21 lines, more than 20. Nothing was saved.',
  );
  await expect(save('../GLOBAL.md', [], ['- Outside.'])).rejects.toThrow('no folder');
  await expect(save('A"B.md', [], ['- Odd.'])).rejects.toThrow('no folder');
  await expect(save('ROCKET.md', ['- Rocket ships on Mondays.'], ['- Rocket ships daily.'])).rejects.toThrow(
    'ROCKET.md has no line "- Rocket ships on Mondays.". Nothing was saved.',
  );
  expect(readMemory(memory)).toEqual(TREE);
  expect(await save('ROCKET.md', [], [...facts(8), '', ...facts(10)])).toBe('Saved ROCKET.md (20 lines).');
  expect(readFileSync(join(memory, 'ROCKET.md'), 'utf8')).toBe(
    ['- Rocket ships on Fridays.', ...facts(8), '', ...facts(10)].join('\n') + '\n',
  );
  // Two chats that each started from the same GLOBAL.md keep both their lines; a changed line stays in its place.
  await save('GLOBAL.md', [], ['- Answer in English.']);
  await save('GLOBAL.md', ['- Use short, plain words.'], ['- Use short, plain words, no jargon.']);
  expect(readFileSync(join(memory, 'GLOBAL.md'), 'utf8')).toBe(
    '- Use short, plain words, no jargon.\n- For Acme work, read ACME.md.\n- For personal projects, read HOME.md.\n- Answer in English.\n',
  );
  expect(await save('ANVIL.md', ['- Anvil runs on Postgres.'], [])).toBe('Removed ANVIL.md.');
  expect(existsSync(join(memory, 'ANVIL.md'))).toBe(false);

  // acobot gets its own folder, with an empty GLOBAL.md made on its first chat, and never sees the coder's.
  await post('/api/chats', { text: 'hi', files: [], access: 'ask', model: MODEL });
  const viewer = fake.calls.instructions.find((call) => call.key === 'acobot.viewer');
  expect(viewer).toMatchObject({
    key: 'acobot.viewer',
    value: expect.stringContaining('![Report](/absolute/path/report.html)'),
  });
  expect(viewer?.value).toContain('![Chart](/absolute/path/chart.png)');
  const plain: string = fake.calls.instructions.filter((call) => call.key === 'acobot.bot')[1].value;
  expect(plain.startsWith(DEFAULT_BOT.prompt)).toBe(true);
  expect(plain).toContain(join(bots, 'acobot', 'memories'));
  expect(plain).not.toContain('For Acme work');
  expect(readMemory(join(bots, 'acobot', 'memories'))).toEqual({ 'GLOBAL.md': '' });
  // Its save_memory writes there, not into the coder's folder.
  await save('GLOBAL.md', [], ['- Say hi first.'], fake.sessionId());
  expect(readMemory(join(bots, 'acobot', 'memories'))).toEqual({ 'GLOBAL.md': '- Say hi first.\n' });
  expect(readFileSync(join(memory, 'GLOBAL.md'), 'utf8')).not.toContain('Say hi');

  expect((await post('/api/chats', { text: 'hi', files: [], model: MODEL, botId: 'nope' })).status).toBe(400);
});
