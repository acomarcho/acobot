import { AUTOMATIONS_PATH } from '@acobot/shared';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import { nextRun } from './automations.ts';
import { DEFAULT_BOT, openDb } from './db.ts';
import { rulesOf } from './runner.ts';
import { automations, chats } from './schema.ts';
import { WORK, MODEL, fakeOpencode, closers, boot, browser, until } from './fixtures/harness.ts';

test('automations from before cron keep their time and days', () => {
  const dir = mkdtempSync(join(WORK + '-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const before = join(dir, 'drizzle');
  cpSync(fileURLToPath(new URL('../drizzle', import.meta.url)), before, { recursive: true });
  const journal = join(before, 'meta', '_journal.json');
  const all = JSON.parse(readFileSync(journal, 'utf8'));
  writeFileSync(
    journal,
    JSON.stringify({ ...all, entries: all.entries.filter((e: { tag: string }) => e.tag < '0015') }),
  );
  const file = join(dir, 'old.db');
  const sqlite = new Database(file);
  migrate(drizzle(sqlite), { migrationsFolder: before });
  sqlite.exec("INSERT INTO bots (id, name, prompt, created_at) VALUES ('acobot', 'acobot', '', 0)");
  const add = sqlite.prepare(
    `INSERT INTO automations (id, name, text, bot_id, model, access, time, days, "on", created_at)
    VALUES (?, 'Digest', 'sum up', 'acobot', 'x/y', 'full', ?, ?, 1, 0)`,
  );
  add.run('weekdays', '09:05', '[0,1,2,3,4]');
  add.run('weekend', '23:30', '[5,6]');
  sqlite.close();
  const rows = openDb(file).select().from(automations).all();
  expect(rows.map((row) => [row.id, row.cron])).toEqual([
    ['weekdays', '5 9 * * 1,2,3,4,5'],
    ['weekend', '30 23 * * 6,0'],
  ]);
});

// An automation as the form sends it.
const AUTOMATION = {
  name: '',
  text: 'say hi\nand keep it short',
  botId: DEFAULT_BOT.id,
  model: MODEL,
  access: 'full',
  cron: '0 9 * * 1-5',
  on: true,
};

test('a bot manages automations visible in the app and the scheduler uses the edited message', async () => {
  const fake = fakeOpencode('chat');
  const { base, post, server } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'schedule a digest', access: 'ask', model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  const session = fake.sessionId();
  const call = (name: string, args = {}) => fake.useTool(name, args, session);
  const input = { text: 'Digest', cron: '0 */6 * * *' };
  const made = await call('create_automation', input);
  const id = made.id;
  expect(made).toMatchObject({ name: 'Digest', cron: '0 */6 * * *', model: MODEL, access: 'ask', on: true });
  await until(() => b.automations.has(id));
  expect(b.automations.get(id)).toEqual(made);
  expect(await call('edit_automation', { id, on: false })).toMatchObject({ nextAt: null });
  const edited = await call('edit_automation', { id, text: 'Weekly report', cron: '30 11 * * mon', on: true });
  expect(edited).toMatchObject({ id, name: 'Digest', cron: '30 11 * * mon', access: 'ask' });
  expect(await call('list_automations')).toEqual([edited]);
  await server.automations.tick(edited.nextAt);
  await until(() => [...b.chats.values()].some((c) => c.automationId === id));
  expect(fake.calls.prompt[1]).toMatchObject({ text: expect.stringContaining('Weekly report') });
  await call('delete_automation', { id });
  await until(() => !b.automations.has(id));
  expect(await call('list_automations')).toEqual([]);
  await expect(call('edit_automation', { id, on: false })).rejects.toThrow(/not found/i);
});

test('automation tools reject invalid schedules and prevent Ask first chats from changing Full access jobs', async () => {
  const fake = fakeOpencode('chat');
  const { post } = await boot(fake.oc);
  await post('/api/chats', { text: 'schedule', access: 'ask', model: MODEL });
  const session = fake.sessionId();
  const { body: job } = await post(AUTOMATIONS_PATH, AUTOMATION);
  const input = { text: 'Report', cron: '0 9 * * 1' };
  await expect(fake.useTool('create_automation', input, 'unknown')).rejects.toThrow(/chat/i);
  for (const change of [{ cron: undefined }, { cron: '0 25 * * *' }, { text: ' ' }, { on: 1 }])
    await expect(fake.useTool('create_automation', { ...input, ...change }, session)).rejects.toThrow();
  for (const name of ['edit_automation', 'delete_automation'])
    await expect(fake.useTool(name, { id: job.id, text: 'run' }, session)).rejects.toThrow(/full access/i);
  expect(await fake.useTool('list_automations', {}, session)).toEqual([job]);
});

test('an automation needs a message, a schedule, a bot, a model you can pick and an access, and every browser hears of it', async () => {
  const { base, post } = await boot(fakeOpencode('chat').oc);
  const b = await browser(base);
  const bad = [
    { text: ' ' },
    { cron: '9:00' },
    { cron: '' },
    { botId: 'nope' },
    { model: 'x/y' },
    { reasoning: 'bogus' },
    { access: 'all' },
    { on: 1 },
  ];
  for (const change of bad) expect((await post(AUTOMATIONS_PATH, { ...AUTOMATION, ...change })).status).toBe(400);
  const before = Date.now();
  const { body: made } = await post(AUTOMATIONS_PATH, AUTOMATION);
  // Without a name it goes by the first line of its message. It runs next at a moment its schedule names.
  expect(made).toMatchObject({ ...AUTOMATION, name: 'say hi' });
  expect(made.nextAt).toBeGreaterThan(before);
  expect(made.nextAt).toBe(nextRun(AUTOMATION.cron, made.nextAt - 1));
  await until(() => b.automations.get(made.id));
  expect((await browser(base)).automations.get(made.id)).toEqual(made);
  // Times are on the server's clock, so browsers are told which clock that is.
  expect(b.utcOffset).toBe(0 - new Date().getTimezoneOffset());

  // Paused, it has no next run. Changes reach the browsers too.
  const { body: paused } = await post(`${AUTOMATIONS_PATH}/${made.id}`, { ...AUTOMATION, name: 'Hi', on: false });
  expect(paused).toMatchObject({ id: made.id, name: 'Hi', on: false, nextAt: null });
  await until(() => b.automations.get(made.id)?.on === false);
  expect((await post(`${AUTOMATIONS_PATH}/${made.id}`, { ...AUTOMATION, cron: '0 9 * * 9' })).status).toBe(400);
  expect((await post(`${AUTOMATIONS_PATH}/nope`, AUTOMATION)).status).toBe(404);

  // A time that already passed today waits for its next day, even though the server was up at that moment.
  const minuteAgo = new Date(Date.now() - 60_000);
  const cron = `${minuteAgo.getMinutes()} ${minuteAgo.getHours()} * * *`;
  const { body: late } = await post(AUTOMATIONS_PATH, { ...AUTOMATION, cron });
  expect(late.nextAt).toBeGreaterThan(Date.now() + 22 * 3_600_000);
});

test("Run now starts a fresh chat with the automation's message, bot, model and access, marked as started by it", async () => {
  const fake = fakeOpencode('chat');
  const { base, post } = await boot(fake.oc);
  const b = await browser(base);
  const settings = { text: 'say hi', botId: 'coding-agent', access: 'ask', on: false };
  const { body: auto } = await post(AUTOMATIONS_PATH, { ...AUTOMATION, ...settings });
  // Also while it is paused.
  const { body: chat } = await post(`${AUTOMATIONS_PATH}/${auto.id}/run`, {});
  expect(chat).toMatchObject({
    automationId: auto.id,
    botId: 'coding-agent',
    access: 'ask',
    model: MODEL,
    title: 'say hi',
  });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  expect(fake.calls.create[0].permissions).toEqual(rulesOf('ask', '.acobot/bots/coding-agent/MEMORY.md'));
  expect(fake.calls.prompt[0]).toMatchObject({ sessionID: fake.sessionId(), text: 'say hi', files: [] });
  // Nobody watched it run, so it waits as unread.
  expect(b.chats.get(chat.id)).toMatchObject({ automationId: auto.id, unread: true });
  expect((await post(`${AUTOMATIONS_PATH}/nope/run`, {})).status).toBe(404);
});

test('an automation keeps a reasoning level of its model, and runs its chats on it', async () => {
  const fake = fakeOpencode('chat');
  const { post } = await boot(fake.oc);
  // Only a level of the model the automation runs on can be saved, and a model without levels takes none.
  for (const change of [{ reasoning: 'bogus' }, { reasoning: 'high', model: 'opencode/big-pickle' }])
    expect((await post(AUTOMATIONS_PATH, { ...AUTOMATION, ...change })).status).toBe(400);
  const { body: auto } = await post(AUTOMATIONS_PATH, { ...AUTOMATION, reasoning: 'high' });
  expect(auto.reasoning).toBe('high');
  const { body: chat } = await post(`${AUTOMATIONS_PATH}/${auto.id}/run`, {});
  expect(chat.reasoning).toBe('high');
  expect(fake.calls.create[0].model).toEqual({ providerID: 'opencode-go', id: 'kimi-k3.1-pro', variant: 'high' });
});

test('an automation can be renamed or paused while OpenCode is down, as long as its model and level stay the same', async () => {
  const fake = fakeOpencode('chat');
  const { post, server } = await boot(fake.oc);
  const { body: auto } = await post(AUTOMATIONS_PATH, { ...AUTOMATION, reasoning: 'high' });
  server.runner.detach();
  const paused = await post(`${AUTOMATIONS_PATH}/${auto.id}`, { ...auto, name: 'Paused digest', on: false });
  expect(paused.status).toBe(200);
  expect(paused.body).toMatchObject({ name: 'Paused digest', on: false, reasoning: 'high', nextAt: null });
  // A changed level is checked against the model, which needs OpenCode.
  expect(
    (await post(`${AUTOMATIONS_PATH}/${auto.id}`, { ...auto, name: 'Paused digest', reasoning: 'low', on: false }))
      .status,
  ).toBe(502);
});

test('the scheduler runs an automation once its time comes, once, then moves on to its next time; never a paused one', async () => {
  const fake = fakeOpencode('chat');
  const { base, post, server } = await boot(fake.oc);
  const b = await browser(base);
  const { body: daily } = await post(AUTOMATIONS_PATH, { ...AUTOMATION, cron: '0 9 * * *' });
  await post(AUTOMATIONS_PATH, { ...AUTOMATION, cron: '0 9 * * *', on: false });
  await server.automations.tick(daily.nextAt - 1);
  expect(fake.calls.create).toBeUndefined();
  // A look that comes late still runs it.
  await server.automations.tick(daily.nextAt + 30_000);
  expect(fake.calls.create).toHaveLength(1);
  await until(() => [...b.chats.values()].some((c) => c.automationId === daily.id));
  const next = nextRun(daily.cron, daily.nextAt + 30_000);
  expect(next).toBeGreaterThan(daily.nextAt);
  await until(() => b.automations.get(daily.id)?.nextAt === next);
  await server.automations.tick(daily.nextAt + 90_000);
  expect(fake.calls.create).toHaveLength(1);
});

test('an hourly automation that was held up for hours runs once, then goes on at the next whole hour', async () => {
  const fake = fakeOpencode('chat');
  const { post, server } = await boot(fake.oc);
  const { body: hourly } = await post(AUTOMATIONS_PATH, { ...AUTOMATION, cron: '0 * * * *' });
  // As after a laptop slept through five runs.
  const late = hourly.nextAt + 5 * 3_600_000 + 60_000;
  await server.automations.tick(late);
  await server.automations.tick(late + 60_000);
  expect(fake.calls.create).toHaveLength(1);
  expect(server.automations.find(hourly.id)!.nextAt).toBe(hourly.nextAt + 6 * 3_600_000);
});

test('runs missed while the server was off are skipped, not made up for', async () => {
  const db = openDb(':memory:');
  const fake = fakeOpencode('chat');
  const first = await boot(fake.oc, db);
  const { body: auto } = await first.post(AUTOMATIONS_PATH, { ...AUTOMATION, cron: '0 9 * * *' });
  // As if the server was off over its time.
  db.update(automations)
    .set({ nextAt: Date.now() - 60_000 })
    .run();
  const second = await boot(fake.oc, db);
  await second.server.automations.tick(Date.now());
  expect(fake.calls.create).toBeUndefined();
  const b = await browser(second.base);
  await until(() => b.automations.get(auto.id));
  expect(b.automations.get(auto.id)!.nextAt).toBe(nextRun(auto.cron, Date.now()));
});

test('deleting an automation keeps the chats it started, which stop saying so', async () => {
  const { base, post, db } = await boot(fakeOpencode('chat').oc);
  const b = await browser(base);
  const { body: auto } = await post(AUTOMATIONS_PATH, AUTOMATION);
  const { body: chat } = await post(`${AUTOMATIONS_PATH}/${auto.id}/run`, {});
  await until(() => b.automations.get(auto.id) && b.chats.get(chat.id)?.status === 'idle');
  expect((await post(`${AUTOMATIONS_PATH}/${auto.id}/delete`, {})).status).toBe(200);
  await until(() => !b.automations.has(auto.id) && b.chats.get(chat.id)?.automationId === null);
  expect(db.select().from(chats).where(eq(chats.id, chat.id)).get()?.automationId).toBeNull();
  expect((await post(`${AUTOMATIONS_PATH}/${auto.id}/delete`, {})).status).toBe(404);
});

test('scheduled wakes follow the earliest active prompt target across refresh, firing and cancellation', async () => {
  const fake = fakeOpencode('chat');
  const { base, post, server } = await boot(fake.oc);
  const b = await browser(base);
  const { body: chat } = await post('/api/chats', { text: 'say hi', files: [], model: MODEL });
  await until(() => b.chats.get(chat.id)?.status === 'idle');
  const before = b.chats.get(chat.id);
  const session = fake.calls.prompt[0].sessionID;
  const due = Date.now() + 300_000;
  const prompt = { type: 'prompt', prompt: 'check', to: { session } } as const;
  const wake = {
    id: 'aut_test',
    name: 'Check build',
    directory: '/',
    projectID: 'test',
    sessionID: 'ses_creator',
    action: prompt,
    status: 'active',
    nextDueAt: due,
    runCount: 0,
    time: { created: 1, updated: 1 },
    trigger: { type: 'at', at: new Date(due).toISOString() },
    tz: 'UTC',
  } as const;
  const other = { ...wake, sessionID: session, nextDueAt: due - 1000 };
  const list = fake.oc.client.experimental.automation;
  const later = { ...wake, id: 'aut_later', nextDueAt: due + 600_000 };
  list.list = async () => [
    later,
    wake,
    { ...other, status: 'done' },
    { ...other, status: 'paused' },
    { ...other, action: { ...prompt, to: { session: 'ses_other' } } },
    { ...other, action: { ...prompt, to: { subagent: 'general' } }, trigger: { type: 'every', every: '1 hour' } },
    { ...other, action: { type: 'code', code: 'return 1' } },
    { ...other, nextDueAt: undefined },
    { ...other, expires: Date.now() - 1 },
  ];
  await server.runner.refreshWakes();
  await until(() => b.wakes.get(chat.id) === due);
  const refreshed = await browser(base);
  await until(() => refreshed.wakes.get(chat.id) === due);
  list.list = async () => [later, { ...wake, status: 'done', lastOutcome: 'fired' }];
  await server.runner.refreshWakes();
  await until(() => refreshed.wakes.get(chat.id) === later.nextDueAt);
  list.list = async () => [];
  await server.runner.refreshWakes();
  await until(() => !b.wakes.size && !refreshed.wakes.size);
  expect(b.chats.get(chat.id)).toEqual(before);
});
