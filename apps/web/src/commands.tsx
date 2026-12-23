// Suggestions for acobot's commands and the skills OpenCode can load, shown while a `/name` is being typed in the
// message box.
import type { Command, Engine } from '@acobot/shared';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { request } from './store';
import { endpoint } from './machines';

// The list, kept for the whole app instead of for one thread. A thread that lost its one request used to show no
// suggestions for as long as it stayed open; with this it shows the list that was already found, and asks again.
export function createCommands(ask: () => Promise<Command[]>) {
  let list: Command[] = [];
  let asking: Promise<boolean> | null = null;
  const told = new Set<() => void>();
  return {
    list: () => list,
    // Called when a new list arrives, so the menu redraws. Returns how to stop being told.
    subscribe(fn: () => void) {
      told.add(fn);
      return () => void told.delete(fn);
    },
    // Asks for a new list: true when one arrived. A failure keeps the last one that did, and asking twice at once
    // asks once.
    refresh(): Promise<boolean> {
      asking ??= ask()
        .then(
          (next) => {
            list = next;
            for (const fn of told) fn();
            return true;
          },
          () => false,
        )
        .finally(() => (asking = null));
      return asking;
    },
  };
}

const lists = new Map<string, ReturnType<typeof createCommands>>();
function list(engine: Engine, owner: string) {
  const path = endpoint(owner, '/api/commands?engine=' + engine);
  if (!lists.has(path))
    lists.set(
      path,
      createCommands(() => request<Command[]>(path)),
    );
  return lists.get(path)!;
}
export const refreshCommands = (engine: Engine, owner = '') => list(engine, owner).refresh();
export const primeCommands = (engine: Engine, owner = '') => {
  if (!list(engine, owner).list().length) void refreshCommands(engine, owner);
};
export function useCommands(engine: Engine, owner = '') {
  const commands = list(engine, owner);
  return useSyncExternalStore(commands.subscribe, commands.list);
}

// The `/name` that ends at the caret: where its slash is and what was typed after it, or null.
// A slash only starts a name at the start of a word, so a path or a link in the message counts for nothing.
function nameAt(text: string, caret: number, codex = false) {
  const typed = (codex ? /(^|\s)[/$](\S*)$/ : /(^|\s)\/(\S*)$/).exec(text.slice(0, caret));
  return typed ? { start: typed.index + typed[1].length, word: typed[2].toLowerCase() } : null;
}

// True while a `/name` is being typed, whether or not anything fits it yet. The list of names may still be on its way,
// and the menu has to ask for it in that case too.
export const naming = (text: string, caret: number, codex = false) => nameAt(text, caret, codex) !== null;

// What to suggest for the `/name` that ends at the caret: where its slash is, and what fits, in the order shown.
// Null when no `/name` is being typed or nothing fits.
export function suggest(list: Command[], text: string, caret: number, codex = false) {
  const at = nameAt(text, caret, codex);
  if (!at) return null;
  const { start, word } = at;
  // A command only runs when it is the whole message. A skill is picked up from anywhere in it.
  const first = text[start] === '/' && !text.slice(0, start).trim();
  const starts = (command: Command) => command.name.toLowerCase().startsWith(word);
  // Later in a message a slash is often just part of the words (`open /docs`), so there only a name that starts with
  // what was typed fits. At the start of a message a name that contains it fits too.
  const fits = (command: Command) =>
    first ? command.name.toLowerCase().includes(word) : command.skill && starts(command);
  // Commands come before skills. Within each, names that start with what was typed come first.
  const rank = (command: Command) => (command.skill ? 2 : 0) + (starts(command) ? 0 : 1);
  const items = list.filter(fits).sort((a, b) => rank(a) - rank(b));
  return items.length ? { start, items } : null;
}

type MenuProps = {
  codex?: boolean;
  items: Command[];
  active: number;
  onActive: (index: number) => void;
  onPick: (c: Command) => void;
};

// Sits right above the message box. The keys are handled by the box itself, so typing never leaves it.
export function CommandMenu({ codex, items, active, onActive, onPick }: MenuProps) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
  }, [active, items]);
  return (
    <div
      ref={list}
      role="listbox"
      aria-label="Commands and skills"
      // Pressing here must not take the caret out of the message box.
      onMouseDown={(e) => e.preventDefault()}
      className="absolute bottom-full left-0 z-40 mb-2 max-h-[min(19rem,45dvh)] w-full scroll-py-1 overflow-y-auto overscroll-contain rounded-lg border border-border bg-card p-1 shadow-float md:w-[28rem]"
    >
      {items.map((command, index) => (
        <div key={`${command.skill}:${command.name}`}>
          {command.skill !== items[index - 1]?.skill && (
            <p className="px-2 pt-2 pb-1 text-2xs text-muted-foreground">{command.skill ? 'Skills' : 'Commands'}</p>
          )}
          <button
            type="button"
            role="option"
            aria-selected={index === active}
            onMouseMove={() => onActive(index)}
            onClick={() => onPick(command)}
            className="flex w-full items-baseline gap-3 rounded-md px-2 py-1.5 text-left aria-selected:bg-muted max-md:flex-col max-md:gap-0"
          >
            <span className="shrink-0 font-mono text-xs">
              {codex && command.skill ? '$' : '/'}
              {command.name}
            </span>
            <span className="min-w-0 truncate text-xs text-muted-foreground max-md:w-full">{command.description}</span>
          </button>
        </div>
      ))}
    </div>
  );
}
