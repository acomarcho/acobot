// Cron expressions: five fields that say when something runs. "0 */6 * * 1-5" is minute 0 of every sixth hour, on any
// date in any month, Monday to Friday.

// The numbers each field names. `days` are days of the week, from Sunday (0) to Saturday (6). `either`: a date and a
// weekday were both picked, and cron then runs on each of them.
export type Cron = {
  minutes: number[];
  hours: number[];
  dates: number[];
  months: number[];
  days: number[];
  either: boolean;
};

// What agents are told about the `cron` field.
export const CRON_HELP =
  'When to run, on this machine’s clock: minute, hour, day of month, month, day of week (Sunday 0). Every hour: "0 * * * *". Every 6 hours: "0 */6 * * *". Weekdays at 9:00: "0 9 * * 1-5".';

const names = (list: string, from: number) => new Map(list.split(' ').map((name, i) => [name, i + from]));
const MONTHS = names('jan feb mar apr may jun jul aug sep oct nov dec', 1);
const WEEKDAYS = names('sun mon tue wed thu fri sat', 0);
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

// The numbers one field names: a list of *, 5, 1-5, */10 or 8-18/2. Null if it is anything else.
function numbersOf(field: string, min: number, max: number, named?: Map<string, number>) {
  const read = (text: string) => (/^\d+$/.test(text) ? Number(text) : (named?.get(text) ?? NaN));
  const found = new Set<number>();
  for (const part of field.toLowerCase().split(',')) {
    const [, range, step] = /^([^/]+)(?:\/(\d+))?$/.exec(part) ?? [];
    if (!range) return null;
    const ends = range === '*' ? [min, max] : range.split('-').map(read);
    // One number with a step, like 5/15, goes on to the end.
    const [from, to = step ? max : from] = ends;
    const by = Number(step ?? 1);
    if (ends.length > 2 || ![from, to].every(Number.isInteger) || from < min || to > max || from > to || !by)
      return null;
    for (let n = from; n <= to; n += by) found.add(n);
  }
  return [...found].sort((a, b) => a - b);
}

// Null if it is not a cron expression, or names a date that never comes, like 30 February.
export function parseCron(text: string): Cron | null {
  const fields = text.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const minutes = numbersOf(fields[0], 0, 59);
  const hours = numbersOf(fields[1], 0, 23);
  const dates = numbersOf(fields[2], 1, 31);
  const months = numbersOf(fields[3], 1, 12, MONTHS);
  const weekdays = numbersOf(fields[4], 0, 7, WEEKDAYS);
  if (!minutes || !hours || !dates || !months || !weekdays) return null;
  const either = !fields[2].startsWith('*') && !fields[4].startsWith('*');
  if (!either && !months.some((month) => dates[0] <= MONTH_DAYS[month - 1])) return null;
  const days = [...new Set(weekdays.map((day) => day % 7))].sort();
  return { minutes, hours, dates, months, days, either };
}

export const DAY = 24 * 60;

// What the easy form can say: every so many minutes, counted from `start` minutes after midnight, on these days of the
// week. Once a day is every 1440 minutes.
export type Easy = { every: number; start: number; days: number[] };

// The easy form of an expression, or null if its times are not evenly spread over the day or it picks dates.
export function easyOf({ minutes, hours, dates, months, days, either }: Cron): Easy | null {
  if (either || dates.length < 31 || months.length < 12) return null;
  const times = hours.flatMap((hour) => minutes.map((minute) => hour * 60 + minute));
  const every = DAY / times.length;
  return times.every((time, i) => time === times[0] + i * every) ? { every, start: times[0], days } : null;
}

// The expression for an easy form. An interval counts from midnight, whatever `start` is, and has to fit a whole number
// of times in an hour or a day.
export function cronOf({ every, start, days }: Easy) {
  const minute = every < 60 ? `*/${every}` : every === DAY ? start % 60 : 0;
  const hour = every === DAY ? Math.floor(start / 60) : every > 60 ? `*/${every / 60}` : '*';
  return `${minute} ${hour} * * ${days.length === 7 ? '*' : days.join(',').replace('1,2,3,4,5', '1-5')}`;
}
