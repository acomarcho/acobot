// Automations: a message sent to a bot in a fresh chat at set times.
//
// Each automation keeps the moment it runs next (`next_at`). Once a minute, every one that is on and whose moment
// has come is run, and its moment moves on to the next one after now. So:
// - a look that comes late still runs it, once;
// - saving it (made, changed or switched back on) counts from that moment, so a time that already passed
//   waits for its next one;
// - when the server starts, every moment is moved past now first: runs missed while it was off are skipped, not
//   made up for. Ten missed digests are worth nothing.
import { parseCron, type Automation, type Chat, type NewAutomation, type NewChat } from '@acobot/shared';
import { desc, eq, getTableColumns, lte } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { chatCols, type Db } from './db.ts';
import type { Hub } from './hub.ts';
import type { Note } from './push.ts';
import { automations, chats } from './schema.ts';

// How often the server looks for automations that are due.
export const CHECK_MS = 60_000;

// The fields that can be changed from a chat as well as from the form.
export function readAutomationFields(body: Record<string, unknown>) {
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  const named = typeof body.name === 'string' ? body.name.trim() : '';
  const cron = typeof body.cron === 'string' ? body.cron.trim() : '';
  if (!text || !parseCron(cron) || typeof body.on !== 'boolean') return null;
  return { cron, name: (named || text.split('\n')[0]).slice(0, 60), text, on: body.on };
}

// The first moment after `after` that the expression names, on this machine's clock. It goes by what the clock shows,
// so every 6 hours is 0:00, 6:00, 12:00 and 18:00 whenever it was saved. When the clock is put forward, a time that is
// jumped over runs an hour later. When it is put back, the hour that comes twice counts once.
export function nextRun(cron: string, after: number) {
  const { minutes, hours, dates, months, days, either } = parseCron(cron)!;
  const day = new Date(after);
  day.setHours(12, 0, 0, 0);
  // 29 February can be eight years away, and on one weekday 40.
  for (const end = after + 41 * 366 * 86_400_000; day.getTime() < end; day.setDate(day.getDate() + 1)) {
    if (!months.includes(day.getMonth() + 1)) continue;
    const date = dates.includes(day.getDate());
    const weekday = days.includes(day.getDay());
    if (either ? !date && !weekday : !date || !weekday) continue;
    for (const hour of hours)
      for (const minute of minutes) {
        const at = new Date(day).setHours(hour, minute, 0, 0);
        if (at > after) return at;
      }
  }
  throw new Error('The schedule never runs.');
}

// The columns the web app sees: all but when it was made.
const { createdAt: _, ...cols } = getTableColumns(automations);

const nextAtOf = (automation: NewAutomation, now: number) => (automation.on ? nextRun(automation.cron, now) : null);

export function openAutomations(
  db: Db,
  hub: Hub,
  create: (body: Required<Omit<NewChat, 'group'>>, automationId: string) => Promise<Chat>,
  notify: (note: Note) => void,
) {
  const find = (id: string) => db.select(cols).from(automations).where(eq(automations.id, id)).get();
  const tell = (automation: Automation) => (hub.toAll({ type: 'automation', automation }), automation);

  // Runs missed while the server was off are skipped.
  const now = Date.now();
  for (const automation of db.select(cols).from(automations).where(eq(automations.on, true)).all())
    db.update(automations)
      .set({ nextAt: nextRun(automation.cron, now) })
      .where(eq(automations.id, automation.id))
      .run();

  // One run: the message in a fresh chat with the automation's bot, model, reasoning level and access.
  const run = ({ id, engine = 'opencode', text, botId, model, reasoning, access, speed = '' }: Automation) =>
    create({ engine, text, files: [], botId, model, reasoning, access, speed }, id);

  return {
    // Newest first, like the chats.
    list: () => db.select(cols).from(automations).orderBy(desc(automations.createdAt)).all(),
    find,
    add: (automation: NewAutomation) =>
      tell(
        db
          .insert(automations)
          .values({ ...automation, id: randomUUID(), nextAt: nextAtOf(automation, Date.now()), createdAt: Date.now() })
          .returning(cols)
          .get(),
      ),
    // The changed automation, or undefined if `id` is not one.
    edit(id: string, automation: NewAutomation) {
      const row = db
        .update(automations)
        .set({ ...automation, nextAt: nextAtOf(automation, Date.now()) })
        .where(eq(automations.id, id))
        .returning(cols)
        .get();
      return row && tell(row);
    },
    // The chats it started stay, and stop saying an automation started them. False if `id` is not one.
    remove(id: string) {
      const freed = db.transaction((tx) => {
        const changed = tx
          .update(chats)
          .set({ automationId: null })
          .where(eq(chats.automationId, id))
          .returning(chatCols)
          .all();
        return tx.delete(automations).where(eq(automations.id, id)).run().changes ? changed : null;
      });
      if (!freed) return false;
      for (const chat of freed) hub.toAll({ type: 'chat', chat });
      hub.toAll({ type: 'automation-gone', id });
      return true;
    },
    run,
    // Runs every automation that is due at `now` (a paused one has no next moment). Each one's next moment is saved
    // before it runs, so the next look cannot run it again while this run is still starting.
    tick(now: number) {
      const due = db.select(cols).from(automations).where(lte(automations.nextAt, now)).all();
      return Promise.all(
        due.map((automation) => {
          tell(
            db
              .update(automations)
              .set({ nextAt: nextRun(automation.cron, now) })
              .where(eq(automations.id, automation.id))
              .returning(cols)
              .get()!,
          );
          // There is no chat to show the reason in, so it goes to the server's output and the user's devices.
          return run(automation).catch((err) => {
            console.error(`Automation ${automation.id} did not run:`, err.message);
            const body = `Did not run: ${err.message}`.slice(0, 200);
            // The id keeps two that fail together apart.
            notify({ title: automation.name, body, path: `/?t=automations&run=${automation.id}`, alert: true });
          });
        }),
      );
    },
  };
}

export type Automations = ReturnType<typeof openAutomations>;
