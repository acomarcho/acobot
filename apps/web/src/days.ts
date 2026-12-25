// Days and times on this device's clock, for the date pills and the time under each bubble.

// Which day something happened.
export const dayOf = (at: number) => new Date(at).toDateString();

export const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format;

const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
export const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const longDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
// The shortest way to say when, for a list: the time today, then the weekday, then the date.
export function when(at: number, now = Date.now()) {
  if (dayOf(at) === dayOf(now)) return clock(at);
  if (now - at < 6 * 86_400_000) return weekday.format(at);
  const thisYear = new Date(at).getFullYear() === new Date(now).getFullYear();
  return (thisYear ? shortDate : longDate).format(at);
}

// The time, with the date in front when it is not today.
export const stamp = (at: number, now = Date.now()) =>
  dayOf(at) === dayOf(now) ? clock(at) : `${shortDate.format(at)}, ${clock(at)}`;

// Rows cut into days. Each day gets its own date pill in the chat.
export function byDay<T extends { at: number }>(rows: T[]): T[][] {
  const days: T[][] = [];
  for (const row of rows) {
    const last = days.at(-1);
    if (last && dayOf(last[0].at) === dayOf(row.at)) last.push(row);
    else days.push([row]);
  }
  return days;
}

// What a date pill says: Today, Yesterday, or the date, with the year only when it is not this year.
export function dayLabel(at: number, now = Date.now()) {
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (dayOf(at) === dayOf(now)) return 'Today';
  if (dayOf(at) === yesterday.toDateString()) return 'Yesterday';
  const date = new Date(at);
  const year = date.getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric';
  return date.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year });
}

// How long something has been going on, short: 45s, 3m 05s, 2h 07m.
export function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const pad = (n: number) => String(n % 60).padStart(2, '0');
  if (seconds < 60) return `${seconds}s`;
  if (minutes < 60) return `${minutes}m ${pad(seconds)}s`;
  return `${Math.floor(minutes / 60)}h ${pad(minutes)}m`;
}
