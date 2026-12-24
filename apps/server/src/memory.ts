import type { Bot, Engine, MemorySchedule, MemorySettings } from '@acobot/shared';
import { nextRun } from './automations.ts';
import { linesOf, type Bots } from './bots.ts';
import { getSetting, setSetting, type Db } from './db.ts';
import type { Runner } from './runner.ts';

export const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
function daily(time: string, now: number) {
  const [hours, minutes] = time.split(':').map(Number);
  return nextRun(`${minutes} ${hours} * * *`, now);
}

// `fallback`: the engine and model to use when the daily schedule is off, or null when none can be used yet.
export function openMemorySchedule(
  db: Db,
  bots: Bots,
  runner: Runner,
  fallback: () => Promise<{ engine: Engine; model: string } | null>,
) {
  const stored = getSetting(db, 'memorySchedule');
  let schedule: MemorySchedule = stored
    ? JSON.parse(stored)
    : { on: false, time: '03:00', engine: 'opencode', model: '' };
  let nextAt = daily(schedule.time, Date.now());
  let running = false;
  // Failed background sorts in a row, by bot. After three, a bot waits for the daily run, the button or a restart.
  const failures = new Map<string, number>();

  // Reorganizes `bot`'s memory, with the lines still waiting in its old MEMORY.md, and saves it straight away.
  // Returns its files after, and whether they changed, or null when a chat changed the memory meanwhile (nothing is
  // saved then, and the waiting lines keep waiting).
  async function consolidate(bot: Bot, engine: Engine, model: string) {
    if (!bots.hasMemory(bot)) return { files: [], changed: false };
    const before = bots.readMemory(bot);
    const notes = bots.pending(bot);
    // Lines already in a file as they are need no sorting.
    const present = new Set(Object.values(before).flatMap(linesOf));
    const after = await runner.consolidate(
      engine,
      model,
      before,
      notes.filter((line) => !present.has(line)),
    );
    const changed = after !== before;
    if (changed && !bots.saveMemory(bot, before, after)) return null;
    bots.sorted(bot, notes);
    failures.delete(bot.id);
    return { files: Object.keys(after), changed };
  }

  return {
    consolidate,
    // Preview the actual next occurrence so the browser can show the right date and daylight saving offset.
    settings(time = schedule.time): MemorySettings {
      return {
        ...schedule,
        time,
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        nextAt: daily(time, Date.now()),
      };
    },
    save(value: MemorySchedule) {
      setSetting(db, 'memorySchedule', JSON.stringify(value));
      schedule = value;
      nextAt = daily(value.time, Date.now());
    },
    async tick(now: number) {
      if (running) return;
      running = true;
      try {
        const due = schedule.on && now >= nextAt;
        // Old lines still waiting, or a file a chat made too long, are sorted on the next check that has a model.
        const waiting = bots
          .list()
          .filter((bot) => (bots.pending(bot).length || bots.tooLong(bot)) && (failures.get(bot.id) ?? 0) < 3);
        const use = waiting.length && (schedule.on && schedule.model ? schedule : await fallback().catch(() => null));
        const sorted = new Set<string>();
        if (use)
          for (const bot of waiting) {
            const done = await consolidate(bot, use.engine, use.model).catch((err) => {
              console.error(`Could not sort the memory of ${bot.id}`, err);
              return null;
            });
            if (done) sorted.add(bot.id);
            else failures.set(bot.id, (failures.get(bot.id) ?? 0) + 1);
          }
        if (!due) return;
        nextAt = daily(schedule.time, now);
        const current = schedule;
        for (const bot of bots.list()) {
          if (current !== schedule) break;
          if (sorted.has(bot.id)) continue;
          try {
            await consolidate(bot, current.engine, current.model);
          } catch (err) {
            console.error(`Memory consolidation failed for ${bot.id}`, err);
          }
        }
      } catch (err) {
        // Like an unreadable memory folder. The next check tries again.
        console.error('Memory check failed', err);
      } finally {
        running = false;
      }
    },
  };
}
