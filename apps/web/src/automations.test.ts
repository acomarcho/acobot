import { expect, test } from 'vite-plus/test';
import { describe, inYourTime, nextLabel, zoneName } from './automations';

// A moment on this machine's clock. 23 October 2026 is a Friday.
const on = (day: number, hours: number, minutes = 0) => new Date(2026, 9, day, hours, minutes).getTime();

const HOUR = 60;
// A time the way this machine writes it, so the tests do not hang on its language.
const clock = (hours: number, minutes = 0) =>
  new Date(2000, 0, 1, hours, minutes).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

test('a clock is named by how far it is ahead of UTC', () => {
  expect(zoneName(0)).toBe('UTC');
  expect(zoneName(7 * HOUR)).toBe('UTC+7');
  expect(zoneName(-8 * HOUR)).toBe('UTC-8');
  // India and Newfoundland are half an hour off.
  expect(zoneName(5.5 * HOUR)).toBe('UTC+5:30');
  expect(zoneName(-3.5 * HOUR)).toBe('UTC-3:30');
});

test('once a day reads as its days and time, and says which clock it is on', () => {
  expect(describe({ cron: '0 9 * * *' }, 0)).toBe(`Every day at ${clock(9)} UTC`);
  expect(describe({ cron: '30 17 * * 1-5' }, 7 * HOUR)).toBe(`Weekdays at ${clock(17, 30)} UTC+7`);
  expect(describe({ cron: '5 0 * * 0,6' }, 0)).toBe(`Weekends at ${clock(0, 5)} UTC`);
  // From Monday, so Sunday comes last.
  expect(describe({ cron: '0 8 * * 0,1,4' }, 0)).toBe(`Mon, Thu, Sun at ${clock(8)} UTC`);
});

test('an interval reads as how often it runs, however it is written', () => {
  expect(describe({ cron: '0 */6 * * *' }, 0)).toBe('Every 6 hours');
  expect(describe({ cron: '0 0,6,12,18 * * *' }, 0)).toBe('Every 6 hours');
  expect(describe({ cron: '0 * * * *' }, 0)).toBe('Every hour');
  expect(describe({ cron: '15 * * * *' }, 0)).toBe('Every hour at :15');
  expect(describe({ cron: '*/15 * * * 1-5' }, 0)).toBe('Every 15 minutes on weekdays UTC');
  expect(describe({ cron: '15,45 * * * *' }, 0)).toBe('Every 30 minutes from :15');
  expect(describe({ cron: '* * * * *' }, 0)).toBe('Every minute');
  expect(describe({ cron: '0 */2 * * 1,4' }, 0)).toBe('Every 2 hours on Mon, Thu UTC');
  expect(describe({ cron: '0 3-23/6 * * *' }, 0)).toBe(`Every 6 hours from ${clock(3)} UTC`);
});

test('another expression reads as its times if there are few, and as it is written if not', () => {
  expect(describe({ cron: '0 9,17 * * 1-5' }, 0)).toBe(`Weekdays at ${clock(9)}, ${clock(17)} UTC`);
  expect(describe({ cron: '0 9 1,15 * *' }, 0)).toBe(`Monthly on day 1, 15 at ${clock(9)} UTC`);
  // The gap over midnight is another one, so this is not every 5 hours.
  for (const cron of ['0 */5 * * *', '*/20 9-17 * * 1-5', '0 9 1 1 *', '0 9 1 * 1', '0 9 */2 * 1', '0 9 */2 * *'])
    expect(describe({ cron }, 0)).toBe(`Cron ${cron} UTC`);
  // While typing in the form.
  expect(describe({ cron: '0 9 *' }, 0)).toBe('');
});

test('a reader on another clock is told the time on theirs', () => {
  const weekdays = { cron: '0 9 * * 1-5' };
  // The case that was reported: the server is on UTC, the person seven hours ahead.
  expect(inYourTime(weekdays, 0, 7 * HOUR)).toBe(` (${clock(16)} your time)`);
  // The other way around, and half an hour off.
  expect(inYourTime(weekdays, 7 * HOUR, 0)).toBe(` (${clock(2)} your time)`);
  expect(inYourTime(weekdays, 0, 5.5 * HOUR)).toBe(` (${clock(14, 30)} your time)`);
  // The same clock needs no second time, wherever it is. Nor does an interval.
  expect(inYourTime(weekdays, 0, 0)).toBe('');
  expect(inYourTime(weekdays, 7 * HOUR, 7 * HOUR)).toBe('');
  expect(inYourTime({ cron: '0 */6 * * *' }, 0, 7 * HOUR)).toBe('');
});

test('past midnight the days move along with the time', () => {
  // Monday evening on the server is Tuesday morning seven hours ahead.
  expect(inYourTime({ cron: '0 20 * * 1-5' }, 0, 7 * HOUR)).toBe(` (Tue, Wed, Thu, Fri, Sat at ${clock(3)} your time)`);
  // Monday morning on the server is Sunday evening eight hours behind.
  expect(inYourTime({ cron: '0 3 * * 1' }, 0, -8 * HOUR)).toBe(` (Sun at ${clock(19)} your time)`);
  expect(inYourTime({ cron: '0 3 * * 0,6' }, 0, -8 * HOUR)).toBe(` (Fri, Sat at ${clock(19)} your time)`);
  // Every day stays every day, so only the time is said.
  expect(inYourTime({ cron: '0 20 * * *' }, 0, 7 * HOUR)).toBe(` (${clock(3)} your time)`);
});

test('the next run says today, tomorrow, the weekday, or the date, by calendar day and not by 24 hours', () => {
  const now = on(23, 23, 50);
  expect(nextLabel(on(23, 23, 55), now)).toBe('Next: Today, 11:55 PM');
  // Ten minutes away, but already tomorrow.
  expect(nextLabel(on(24, 0, 0), now)).toBe('Next: Tomorrow, 12:00 AM');
  expect(nextLabel(on(26, 9), now)).toBe('Next: Monday, 9:00 AM');
  expect(nextLabel(on(30, 9), now)).toBe('Next: Oct 30, 9:00 AM');
  expect(nextLabel(null, now)).toBe('Paused');
});
