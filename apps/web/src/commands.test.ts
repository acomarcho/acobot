import type { Command } from '@acobot/shared';
import { expect, test } from 'vite-plus/test';
import { createCommands, naming, suggest } from './commands';
// The skills a real OpenCode found from the home folder.
import SKILLS from '../../server/src/fixtures/skills.json' with { type: 'json' };

// As the server sends them: acobot's commands, then the skills by name.
const LIST: Command[] = [
  { name: 'compact', description: '', skill: false },
  ...SKILLS.map((s) => ({ name: s.id, description: '', skill: true })).sort((a, b) => a.name.localeCompare(b.name)),
];

// What is suggested when `text` has been typed and the caret is at its end, or where `|` is.
const typed = (text: string) => {
  const caret = text.includes('|') ? text.indexOf('|') : text.length;
  const found = suggest(LIST, text.replace('|', ''), caret);
  return found && { start: found.start, names: found.items.map((c) => c.name) };
};

test('a slash that starts the message suggests the commands, then every skill', () => {
  expect(typed('/')).toEqual({ start: 0, names: LIST.map((c) => c.name) });
  // Blank space in front does not count: it is cut off when the message is sent.
  expect(typed('  \n/')?.names).toHaveLength(LIST.length);
});

test('Codex dollar mentions offer only skills and replace the complete word', () => {
  expect(suggest(LIST, '$com', 4, true)?.items.map((item) => item.name)).toEqual(['computer-use']);
  expect(suggest(LIST, 'use $cave', 9, true)?.start).toBe(4);
  expect(suggest(LIST, '$com', 4)).toBeNull();
  expect(suggest(LIST, '/com', 4, true)?.items[0].name).toBe('compact');
});

test('a slash later in the message suggests skills only', () => {
  expect(typed('make it short /conc')).toEqual({ start: 14, names: ['concise-mode'] });
  expect(typed('first line\n/cave')).toEqual({ start: 11, names: ['caveman'] });
  // Commands only run as the whole message, so later on only the skill shows.
  expect(typed('then /comp')?.names).toEqual(['computer-use']);
});

test('typing narrows the list: commands first, and names that start with it before names that contain it', () => {
  expect(typed('/com')?.names).toEqual(['compact', 'computer-use']);
  expect(typed('/con')?.names).toEqual(['concise-mode', 'lark-contact']);
  expect(typed('/CAVE')?.names).toEqual(['caveman']);
  // Nothing starts with it, so only names that contain it.
  expect(typed('/review')?.names).toEqual(['custom-pr-review', 'fresh-reviewer-loop']);
  expect(typed('/do')?.names).toEqual(['docs', 'docx', 'lark-doc', 'lark-markdown']);
  // Later in the message a name has to start with what was typed.
  expect(typed('make it short /review')).toBeNull();
});

test('only the name the caret is in counts', () => {
  expect(typed('/cav| and then more')).toEqual({ start: 0, names: ['caveman'] });
  expect(typed('do /grill| it')).toEqual({ start: 3, names: ['grill-me'] });
  // The caret has left the name.
  expect(typed('/caveman |')).toBeNull();
  expect(typed('|/caveman')).toBeNull();
});

test('nothing is suggested for a path, a link, a fraction or a name nobody has', () => {
  for (const text of [
    'look at src/',
    'see https://example.com/c',
    'half is 1/2',
    'open /usr/bin',
    '/nothing-like-it',
    '',
  ])
    expect(typed(text), text).toBeNull();
});

// A list of one command, as the server sends it.
const ADDED: Command = { name: 'just-added', description: 'Written a moment ago.', skill: true };

test('a list that was found stays when the next ask fails, and is replaced when one lands', async () => {
  let fail = true;
  const commands = createCommands(async () => {
    if (fail) throw new Error('Failed to fetch');
    return LIST;
  });
  // The first ask, in a thread whose one request is lost: nothing to show.
  expect(await commands.refresh()).toBe(false);
  expect(commands.list()).toEqual([]);
  // A new thread asks again and gets it.
  fail = false;
  expect(await commands.refresh()).toBe(true);
  expect(commands.list()).toEqual(LIST);
  // A later ask fails, and the list that was already found is kept.
  fail = true;
  expect(await commands.refresh()).toBe(false);
  expect(commands.list()).toEqual(LIST);
});

test('a skill added or removed shows up on the next ask, not a list from before', async () => {
  let found = LIST;
  const commands = createCommands(async () => found);
  await commands.refresh();
  expect(commands.list().map((c) => c.name)).not.toContain('just-added');
  found = [...LIST, ADDED].sort((a, b) => a.name.localeCompare(b.name));
  await commands.refresh();
  expect(commands.list().map((c) => c.name)).toContain('just-added');
  found = LIST.filter((c) => c.name !== 'concise-mode');
  await commands.refresh();
  expect(commands.list().map((c) => c.name)).not.toContain('concise-mode');
});

test('a menu opening while a request is still out asks once, not once per opening', async () => {
  let asked = 0;
  let answer!: (list: Command[]) => void;
  const commands = createCommands(() => (asked++, new Promise<Command[]>((resolve) => (answer = resolve))));
  const first = commands.refresh();
  const second = commands.refresh();
  expect(asked).toBe(1);
  answer(LIST);
  expect(await first).toBe(true);
  expect(await second).toBe(true);
  expect(commands.list()).toEqual(LIST);
});

test('the menu is told when a list arrives, and not once it has stopped listening', async () => {
  const commands = createCommands(async () => LIST);
  const seen: number[] = [];
  const stop = commands.subscribe(() => seen.push(commands.list().length));
  await commands.refresh();
  stop();
  await commands.refresh();
  // Told once, while it was listening.
  expect(seen).toEqual([LIST.length]);
});

test('a name being typed counts before anything fits it, so the menu can ask for a list it does not have yet', () => {
  for (const text of ['/', '/c', '/nothing-like-it', 'make it short /conc', 'first line\n/cave'])
    expect(naming(text, text.length), text).toBe(true);
  // The caret has left the name, or there was never one.
  expect(naming('/caveman ', 9)).toBe(false);
  expect(naming('/cav|eman', 4)).toBe(true);
  for (const text of ['look at src/', 'see https://example.com/c', 'half is 1/2', '', 'no slash'])
    expect(naming(text, text.length), text).toBe(false);
});
