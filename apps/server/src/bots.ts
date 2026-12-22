import type { Bot, NewBot } from '@acobot/shared';
import { asc, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db.ts';
import { bots } from './schema.ts';

// A bot's memory is a folder of Markdown files. Every chat starts with GLOBAL.md; the others are read when a line
// in GLOBAL.md, or in a file it points to, says the task needs them.
export const GLOBAL = 'GLOBAL.md';
export const MAX_LINES = 20;
export const MEMORY_FILE = /^[^/\\]+\.md$/;
// File name -> contents.
export type Memory = Record<string, string>;

// How the files are kept. Chats follow these when they write, and consolidation when it reorganizes.
export const MEMORY_RULES = `- ${GLOBAL} holds only what applies to every task: how to work with the user, like how to talk and what to always or never do, and lasting facts about them. It also points to each broad area's file, like "For <area> work, read <AREA>.md."
- Knowledge about one area goes in that area's file, named after it in capitals. Once a project inside an area has a few lines, it gets its own file, pointed to from the area's file the same way, not from ${GLOBAL}.
- Keep every file at ${MAX_LINES} lines or fewer, not counting empty ones. Write one short, plain sentence per line. Keep general lessons, not single events.
- Change or remove a line that is outdated instead of adding another. Split a file that gets too long into narrower files in the same folder.`;

// Told to every bot after its own prompt. Only GLOBAL.md is read when the chat starts, so the start of the chat
// stays the same for every turn (and OpenCode's prompt cache keeps working).
const memoryNote = (
  dir: string,
  codex: boolean,
) => `Your memory is the folder ${dir}. Its ${GLOBAL} is shown below as it was when this chat started. When the task matches a line there that says to read another file, read that file from the folder before you act, and follow its lines the same way. Find files only by following these lines, not by searching the folder, and skip the ones the task does not need.
When you learn something worth keeping for later chats (about the user, what they like, their projects, decisions), save it in the right file with your edit tool. Follow these rules:
${MEMORY_RULES}
${codex ? 'Request approval if the sandbox requires it.' : 'You may change these files without asking.'} Changes to ${GLOBAL} show up from your next chat on.
Your past chats with the user are kept too. When the user mentions something that is neither in this chat nor in your memory, look it up before answering: search them with acobot's search_chats tool, then read the best match with its read_chat tool.`;

const sameMemory = (a: Memory, b: Memory) => JSON.stringify(a) === JSON.stringify(b);

// The files as one text, the way consolidation reads and returns them.
export const showMemory = (memory: Memory) =>
  Object.entries(memory)
    .map(([name, text]) => `<file name="${name}">\n${text.trim()}\n</file>`)
    .join('\n');

// Whether `text` names the file `name`, like "read ROCKET.md".
export const mentions = (text: string, name: string) =>
  new RegExp(`(?<![\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(text);

// The files in a consolidation reply. Throws when they break the rules: a bad or repeated name, no GLOBAL.md, a file
// over MAX_LINES lines, or a file that no line in GLOBAL.md, or in a file it points to, names (it would never be read).
export function parseMemory(text: string): Memory {
  const memory: Memory = {};
  const broken = (why: string) => new Error(`The model broke the memory rules: ${why}. Try again.`);
  for (const [, name, body] of text.matchAll(/<file name="([^"]*)">(.*?)<\/file>/gs)) {
    if (!MEMORY_FILE.test(name) || name in memory || body.includes('<file')) throw broken(`bad file ${name}`);
    const lines = body.split('\n').filter((line) => line.trim());
    if (lines.length > MAX_LINES) throw broken(`${name} has ${lines.length} lines`);
    if (body.trim() || name === GLOBAL) memory[name] = body.trim() + '\n';
  }
  if (!memory[GLOBAL]?.trim()) throw broken(`no ${GLOBAL}`);
  const reached = new Set([GLOBAL]);
  for (const from of reached)
    for (const name of Object.keys(memory)) if (mentions(memory[from], name)) reached.add(name);
  const lost = Object.keys(memory).find((name) => !reached.has(name));
  if (lost) throw broken(`nothing points to ${lost}`);
  return Object.fromEntries(Object.entries(memory).sort(([a], [b]) => (a < b ? -1 : 1)));
}

// The bots, kept in the database, and their memory: a folder per bot, `<dir>/<id>/memories`.
export function openBots(db: Db, dir: string) {
  const memoryOf = (id: string) => join(dir, id, 'memories');
  const withMemory = ({ id, name, prompt }: typeof bots.$inferSelect): Bot => ({
    id,
    name,
    prompt,
    memory: memoryOf(id),
  });
  // Every memory file, by name.
  const readMemory = (bot: Bot): Memory =>
    existsSync(bot.memory)
      ? Object.fromEntries(
          readdirSync(bot.memory)
            .filter((name) => MEMORY_FILE.test(name))
            .sort()
            .map((name) => [name, readFileSync(join(bot.memory, name), 'utf8')]),
        )
      : {};
  // Swaps in a whole new folder, unless a chat changed the memory since `before` was read. The folder it replaces
  // is kept as `memories.bak`.
  const saveMemory = (bot: Bot, before: Memory, after: Memory) => {
    const temp = `${bot.memory}.${randomUUID()}`;
    try {
      mkdirSync(temp, { recursive: true, mode: 0o700 });
      for (const [name, text] of Object.entries(after)) writeFileSync(join(temp, name), text, { mode: 0o600 });
      if (!sameMemory(readMemory(bot), before)) return false;
      if (existsSync(bot.memory)) {
        rmSync(`${bot.memory}.bak`, { recursive: true, force: true });
        renameSync(bot.memory, `${bot.memory}.bak`);
      }
      renameSync(temp, bot.memory);
      return true;
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  };
  const list = () => db.select().from(bots).orderBy(asc(bots.createdAt)).all().map(withMemory);
  return {
    readMemory,
    saveMemory,
    list,
    // Before memory was a folder, it was one file, `<dir>/<id>/MEMORY.md`. It stays, since chats started before then
    // may still write it. Its new lines go into GLOBAL.md (the whole file, as is, when GLOBAL.md is empty) and are
    // added to `MEMORY.md.migrated`, the lines already taken. Returns the bots whose GLOBAL.md got lines.
    // With `all`, it also returns the bots whose GLOBAL.md is still only that copy, because sorting it was cut short.
    migrate: (all = false) =>
      list().filter((bot) => {
        const legacy = join(dir, bot.id, 'MEMORY.md');
        const kept = `${legacy}.migrated`;
        try {
          const old = existsSync(kept) ? readFileSync(kept, 'utf8') : '';
          if (existsSync(legacy)) {
            const text = readFileSync(legacy, 'utf8');
            const known = new Set(old.split('\n'));
            const added = text.split('\n').filter((line) => line.trim() && !known.has(line));
            const before = readMemory(bot);
            const global = before[GLOBAL]?.trim() ? `${before[GLOBAL].trimEnd()}\n${added.join('\n')}\n` : text;
            if (added.length && !saveMemory(bot, before, { ...before, [GLOBAL]: global })) return false;
            if (added.length || !existsSync(kept))
              writeFileSync(kept, old ? `${old.trimEnd()}\n${added.join('\n')}\n` : text, { mode: 0o600 });
            if (added.length) return true;
          }
          return all && old.trim() !== '' && sameMemory(readMemory(bot), { [GLOBAL]: old });
        } catch (err) {
          console.error(`Could not move the old memory of ${bot.id}`, err);
          return false;
        }
      }),
    // The bot, or null if `id` is not one.
    get(id: unknown): Bot | null {
      if (typeof id !== 'string') return null;
      const row = db.select().from(bots).where(eq(bots.id, id)).get();
      return row ? withMemory(row) : null;
    },
    add: (bot: NewBot) =>
      withMemory(
        db
          .insert(bots)
          .values({ id: randomUUID(), ...bot, createdAt: Date.now() })
          .returning()
          .get(),
      ),
    // The changed bot, or null if `id` is not one.
    edit(id: string, bot: NewBot) {
      const row = db.update(bots).set(bot).where(eq(bots.id, id)).returning().get();
      return row ? withMemory(row) : null;
    },
    // What a chat with `bot` starts with: its prompt, how its memory works, then GLOBAL.md as it is now.
    // The folder and an empty GLOBAL.md are made on the bot's first chat.
    brief(bot: Bot, codex = false) {
      mkdirSync(bot.memory, { recursive: true });
      const file = join(bot.memory, GLOBAL);
      writeFileSync(file, '', { flag: 'a' });
      const memory = readFileSync(file, 'utf8').trim();
      return `${bot.prompt}\n\n${memoryNote(bot.memory, codex)}\n\n<memory>\n${memory}\n</memory>`;
    },
  };
}

export type Bots = ReturnType<typeof openBots>;
