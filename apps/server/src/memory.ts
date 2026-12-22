import type { Bot, Engine, MemorySchedule, MemorySettings } from '@acobot/shared';
import { nextRun } from './automations.ts';
import type { Bots } from './bots.ts';
import { getSetting, setSetting, type Db } from './db.ts';
import type { Runner } from './runner.ts';

const daily = (time: string, now: number) => nextRun({ time, days: [0, 1, 2, 3, 4, 5, 6] }, now);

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
  // Bots whose GLOBAL.md got lines from their old single memory file. They are sorted into files on the next check
  // that has a model.
  let moved = bots.migrate(true);
  const tries = new Map<string, number>();

  // Reorganizes `bot`'s memory and saves it straight away. Returns its files after, and whether they changed, or
  // null when a chat changed the memory meanwhile (nothing is saved then).
  async function consolidate(bot: Bot, engine: Engine, model: string) {
    const before = bots.readMemory(bot);
    if (!Object.values(before).some((text) => text.trim())) return { files: [], changed: false };
    const after = await runner.consolidate(engine, model, before);
    const changed = after !== before;
    if (changed && !bots.saveMemory(bot, before, after)) return null;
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
      for (const bot of bots.migrate()) if (!moved.some((b) => b.id === bot.id)) moved.push(bot);
      const due = schedule.on && now >= nextAt;
      if (!due && !moved.length) return;
      running = true;
      try {
        const use = moved.length && (schedule.on && schedule.model ? schedule : await fallback().catch(() => null));
        if (use)
          for (const bot of [...moved]) {
            const done = await consolidate(bot, use.engine, use.model).catch((err) => {
              console.error(`Memory migration could not sort ${bot.id} into files`, err);
              return null;
            });
            // A failed sort is tried again on the next checks, at most three times in a row.
            const failed = done ? 0 : (tries.get(bot.id) ?? 0) + 1;
            tries.set(bot.id, failed % 3);
            if (!failed || failed === 3) moved = moved.filter((b) => b.id !== bot.id);
          }
        if (!due) return;
        nextAt = daily(schedule.time, now);
        const current = schedule;
        for (const bot of bots.list()) {
          if (current !== schedule) break;
          try {
            await consolidate(bot, current.engine, current.model);
          } catch (err) {
            console.error(`Memory consolidation failed for ${bot.id}`, err);
          }
        }
      } finally {
        running = false;
      }
    },
  };
}
