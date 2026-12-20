import type { MemorySchedule, MemorySettings } from '@acobot/shared';
import { nextRun } from './automations.ts';
import type { Bots } from './bots.ts';
import { getSetting, setSetting, type Db } from './db.ts';
import type { Runner } from './runner.ts';

const daily = (time: string, now: number) => nextRun({ time, days: [0, 1, 2, 3, 4, 5, 6] }, now);

export function openMemorySchedule(db: Db, bots: Bots, runner: Runner) {
  const stored = getSetting(db, 'memorySchedule');
  let schedule: MemorySchedule = stored
    ? JSON.parse(stored)
    : { on: false, time: '03:00', engine: 'opencode', model: '' };
  let nextAt = daily(schedule.time, Date.now());
  let running = false;

  return {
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
      if (!schedule.on || now < nextAt || running) return;
      nextAt = daily(schedule.time, now);
      const current = schedule;
      running = true;
      try {
        for (const bot of bots.list()) {
          if (current !== schedule) break;
          try {
            const before = bots.readMemory(bot);
            if (!before.trim()) continue;
            const after = await runner.consolidate(current.engine, current.model, before);
            if (current === schedule && after !== before) bots.saveMemory(bot, before, after, true);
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
