import type { Bot, NewBot } from '@acobot/shared';
import { asc, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
export const MEMORY_RULES = `- ${GLOBAL} holds only how to work with the user in any task, like how to talk and what to always or never do, and one line for each broad area saying which file to read, like "For <area> work, read <AREA>.md."
- Knowledge about one area goes in that area's file, named after it in capitals. Each project in an area gets its own file from its first fact, pointed to from the area's file the same way, like "For <project> work, read <PROJECT>.md."
- Keep every file at ${MAX_LINES} lines or fewer, blank lines included. Write one short, plain sentence per line. Keep general lessons, not single events.
- Change or remove a line that is outdated instead of adding another. Split a file that gets too long into narrower files in the same folder.`;

// Told to every bot after its own prompt. Only GLOBAL.md is read when the chat starts, so the start of the chat
// stays the same for every turn (and OpenCode's prompt cache keeps working).
const memoryNote = (
  dir: string,
) => `Your memory is the folder ${dir}. Its ${GLOBAL} is shown below as it was when this chat started. When the task matches a line there that says to read another file, read that file from the folder before you act, and follow its lines the same way. Find files only by following these lines, not by searching the folder, and skip the ones the task does not need.
When you learn something worth keeping for later chats (how the user likes to work, their projects, decisions), save it in the right file with acobot's save_memory tool, not by editing the files yourself. Follow these rules:
${MEMORY_RULES}
save_memory refuses a change that would take a file over the line limit; then shorten lines or move some to narrower files. Changes to ${GLOBAL} show up from your next chat on.
Your past chats with the user are kept too. When the user mentions something that is neither in this chat nor in your memory, look it up before answering: search them with acobot's search_chats tool, then read the best match with its read_chat tool.`;

// Exact contents, so a file only tidied (like a blank line removed) still counts as changed.
export const sameMemory = (a: Memory, b: Memory) => JSON.stringify(a) === JSON.stringify(b);

// A file's lines, blank ones included. The newline that ends the last line does not start another.
export const linesOf = (text: string) => (text ? text.replace(/\n$/, '').split('\n') : []);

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
    const lines = linesOf(body.trim()).length;
    if (lines > MAX_LINES) throw broken(`${name} has ${lines} lines`);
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
  // Before memory was a folder, it was one file, `<dir>/<id>/MEMORY.md`. It stays as it was, and chats started
  // before then may still write it. Its lines wait there, out of every chat, until consolidation sorts them into
  // the folder; `MEMORY.md.migrated` lists the lines already sorted. These are the ones still waiting.
  const pending = (bot: Bot) => {
    const legacy = join(dir, bot.id, 'MEMORY.md');
    if (!existsSync(legacy)) return [];
    const done = new Set(existsSync(`${legacy}.migrated`) ? linesOf(readFileSync(`${legacy}.migrated`, 'utf8')) : []);
    return linesOf(readFileSync(legacy, 'utf8')).filter((line) => line.trim() && !done.has(line));
  };
  const list = () => db.select().from(bots).orderBy(asc(bots.createdAt)).all().map(withMemory);
  return {
    readMemory,
    saveMemory,
    list,
    pending,
    // Whether the bot has anything to consolidate: a memory file with words in it, or lines waiting in MEMORY.md.
    hasMemory: (bot: Bot) => Object.values(readMemory(bot)).some((text) => text.trim()) || pending(bot).length > 0,
    // Whether a memory file is longer than the rules allow, as a chat can make it.
    tooLong: (bot: Bot) => Object.values(readMemory(bot)).some((text) => linesOf(text).length > MAX_LINES),
    // How chats change memory, through acobot's save_memory tool: take out lines the file has now, and put new ones
    // where the first removed line was, or at the end. Lines saved meanwhile by another chat or by consolidation stay.
    // Refused, with nothing saved, when the name is bad, a line to remove is not there, or the file would be too long.
    // A file left empty is removed, except GLOBAL.md.
    write(bot: Bot, name: string, remove: string[], add: string[]) {
      // No quotes or brackets, so the name still reads back from showMemory.
      if (!MEMORY_FILE.test(name) || /["<>]/.test(name))
        throw new Error('Use a file name like AREA.md, with no folder.');
      const file = join(bot.memory, name);
      const lines: (string | null)[] = linesOf(existsSync(file) ? readFileSync(file, 'utf8') : '');
      for (const line of remove) {
        const at = lines.findIndex((kept) => kept !== null && kept.trim() === line.trim());
        if (at < 0) throw new Error(`${name} has no line "${line}". Nothing was saved. Read the file again.`);
        lines[at] = null;
      }
      const first = lines.indexOf(null);
      lines.splice(first < 0 ? lines.length : first, 0, ...add);
      const text = lines
        .filter((line) => line !== null)
        .join('\n')
        .trim();
      const count = linesOf(text).length;
      if (count > MAX_LINES)
        throw new Error(
          `${name} would have ${count} lines, more than ${MAX_LINES}. Nothing was saved. Shorten lines, or move some to a narrower file and point to it.`,
        );
      mkdirSync(bot.memory, { recursive: true });
      if (!text && name !== GLOBAL) {
        rmSync(file, { force: true });
        return `Removed ${name}.`;
      }
      const temp = `${file}.${randomUUID()}`;
      writeFileSync(temp, text ? text + '\n' : '', { mode: 0o600 });
      renameSync(temp, file);
      return `Saved ${name} (${count} lines).`;
    },
    // Call once `lines` from pending() are in the folder.
    sorted(bot: Bot, lines: string[]) {
      if (lines.length)
        appendFileSync(join(dir, bot.id, 'MEMORY.md.migrated'), lines.join('\n') + '\n', { mode: 0o600 });
    },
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
    brief(bot: Bot) {
      mkdirSync(bot.memory, { recursive: true });
      const file = join(bot.memory, GLOBAL);
      writeFileSync(file, '', { flag: 'a' });
      const lines = linesOf(readFileSync(file, 'utf8'));
      // A chat may have made it too long. Show what fits and say so; consolidation shortens it on its next check.
      const over =
        lines.length > MAX_LINES
          ? `\n${GLOBAL} has ${lines.length} lines, more than the ${MAX_LINES} shown. Read the rest from the file when the task needs it.`
          : '';
      return `${bot.prompt}\n\n${memoryNote(bot.memory)}\n\n<memory>\n${lines.slice(0, MAX_LINES).join('\n')}\n</memory>${over}`;
    },
  };
}

export type Bots = ReturnType<typeof openBots>;
