import { cronOf, easyOf, parseCron } from '@acobot/shared';
import { afterEach, expect, test } from 'vite-plus/test';
import { nextRun } from './automations.ts';

// Moments on this machine's clock. 5 October 2026 is a Monday.
const at = (day: number, time: string) => new Date(`2026-10-${String(day).padStart(2, '0')}T${time}:00`).getTime();
// The first few runs after a moment.
function runs(cron: string, after: number, count = 1) {
  const found: number[] = [];
  while (found.length < count) found.push((after = nextRun(cron, after)));
  return found;
}

const zone = process.env.TZ;
afterEach(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

test('once a day: the first moment after now that the schedule names', () => {
  // Later today, then tomorrow once today's moment has come.
  expect(runs('0 9 * * 1-5', at(5, '08:59'), 2)).toEqual([at(5, '09:00'), at(6, '09:00')]);
  // Friday evening: over the weekend to Monday.
  expect(runs('0 9 * * 1-5', at(9, '18:00'))).toEqual([at(12, '09:00')]);
  // Only Sundays, asked on a Sunday after the time: a whole week on.
  expect(runs('30 7 * * 0', at(11, '07:31'))).toEqual([at(18, '07:30')]);
});

test('intervals follow the clock, whenever they were saved', () => {
  expect(runs('0 * * * *', at(5, '09:20'), 2)).toEqual([at(5, '10:00'), at(5, '11:00')]);
  expect(runs('15 * * * *', at(5, '09:15'))).toEqual([at(5, '10:15')]);
  expect(runs('0 */6 * * *', at(5, '09:20'), 4)).toEqual([
    at(5, '12:00'),
    at(5, '18:00'),
    at(6, '00:00'),
    at(6, '06:00'),
  ]);
  // On weekdays only: Friday's last one, then Monday's first.
  expect(runs('*/30 * * * 1-5', at(9, '23:10'), 2)).toEqual([at(9, '23:30'), at(12, '00:00')]);
});

test('dates, months and weekdays work as in cron', () => {
  const on = (text: string) => new Date(text + 'T09:00:00').getTime();
  expect(runs('0 9 31 * *', at(5, '09:00'), 2)).toEqual([at(31, '09:00'), on('2026-12-31')]);
  expect(runs('0 9 29 2 *', at(5, '09:00'))).toEqual([on('2028-02-29')]);
  // A date and a weekday: on either. A weekday and every date: on that weekday.
  expect(runs('0 9 7 * mon', at(5, '09:00'), 2)).toEqual([at(7, '09:00'), at(12, '09:00')]);
  expect(runs('0 9 */1 * mon', at(5, '09:00'))).toEqual([at(12, '09:00')]);
});

test('when the clock changes, a skipped time runs an hour later and a repeated hour counts once', () => {
  process.env.TZ = 'America/New_York';
  const utc = (text: string) => Date.parse(text + 'Z');
  // 8 March 2026: 2:00 to 3:00 does not exist. It is 7:00 UTC when the clock jumps to 3:00.
  expect(runs('30 2 * * *', utc('2026-03-08T00:00'), 2)).toEqual([utc('2026-03-08T07:30'), utc('2026-03-09T06:30')]);
  expect(runs('0 * * * *', utc('2026-03-08T05:00'), 3)).toEqual([
    utc('2026-03-08T06:00'),
    utc('2026-03-08T07:00'),
    utc('2026-03-08T08:00'),
  ]);
  // 1 November 2026: 1:00 to 2:00 comes twice, at 5:00 and 6:00 UTC.
  expect(runs('30 1 * * *', utc('2026-11-01T00:00'), 2)).toEqual([utc('2026-11-01T05:30'), utc('2026-11-02T06:30')]);
  expect(runs('0 * * * *', utc('2026-11-01T04:30'), 2)).toEqual([utc('2026-11-01T05:00'), utc('2026-11-01T07:00')]);
});

test('an expression has five fields with numbers that exist, and a date that comes', () => {
  expect(parseCron(' 5,1  8-18/5 1 JAN,mar sun-tue ')).toEqual({
    minutes: [1, 5],
    hours: [8, 13, 18],
    dates: [1],
    months: [1, 3],
    days: [0, 1, 2],
    either: true,
  });
  // Sunday is 0 and 7. A number with a step goes on to the end.
  expect(parseCron('40/10 0 * * 5-7')).toMatchObject({ minutes: [40, 50], days: [0, 5, 6] });
  for (const bad of ['', '0 9 * *', '0 0 9 * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '* * * * 8'])
    expect(parseCron(bad), bad).toBeNull();
  for (const bad of [
    '*/0 * * * *',
    '9-5 * * * *',
    '1-2-3 * * * *',
    '5- * * * *',
    '1.5 * * * *',
    '-1 * * * *',
    '@hourly',
  ])
    expect(parseCron(bad), bad).toBeNull();
  for (const bad of ['1, * * * *', '1/2/3 * * * *', 'mon * * * *', '0 9 30 2 *', '0 9 31 4,6 *'])
    expect(parseCron(bad), bad).toBeNull();
});

test('what the easy form says survives being saved', () => {
  const weekdays = [1, 2, 3, 4, 5];
  const all = [0, 1, 2, 3, 4, 5, 6];
  for (const easy of [
    { every: 1440, start: 545, days: weekdays },
    { every: 360, start: 0, days: all },
    { every: 60, start: 0, days: [0] },
    { every: 15, start: 0, days: all },
  ])
    expect(easyOf(parseCron(cronOf(easy))!)).toEqual(easy);
  expect(cronOf({ every: 360, start: 0, days: all })).toBe('0 */6 * * *');
  expect(cronOf({ every: 1440, start: 540, days: weekdays })).toBe('0 9 * * 1-5');
  // Not evenly spread over the day, or on dates.
  for (const cron of ['0 9,17 * * *', '0 */5 * * *', '0 9 1 * *', '0 9 * 1 *', '0 9 1-31 * 1'])
    expect(easyOf(parseCron(cron)!), cron).toBeNull();
});
