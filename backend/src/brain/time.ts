/** Time helpers. All instants are UTC `Date`s; "local" means the configured time zone. */

export interface LocalParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number; // 0-23
  minute: number;
  weekday: number; // 0 = Sunday
  dateKey: string; // YYYY-MM-DD in the local zone
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

export function localParts(date: Date, timeZone: string): LocalParts {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
  });
  const get: Record<string, string> = {};
  for (const p of fmt.formatToParts(date)) get[p.type] = p.value;
  const year = Number(get.year);
  const month = Number(get.month);
  const day = Number(get.day);
  return {
    year,
    month,
    day,
    hour: Number(get.hour),
    minute: Number(get.minute),
    weekday: WEEKDAYS.indexOf((get.weekday ?? "").toLowerCase().slice(0, 3) as (typeof WEEKDAYS)[number]),
    dateKey: `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
  };
}

function offsetMinutes(date: Date, timeZone: string): number {
  const p = localParts(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  const floored = Math.floor(date.getTime() / 60000) * 60000;
  return Math.round((asUtc - floored) / 60000);
}

/** Converts a local wall-clock time to the matching UTC instant. */
export function zonedToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  let ms = guess - offsetMinutes(new Date(guess), timeZone) * 60000;
  const corrected = guess - offsetMinutes(new Date(ms), timeZone) * 60000;
  if (corrected !== ms) ms = corrected;
  return new Date(ms);
}

export function startOfLocalDay(date: Date, timeZone: string): Date {
  const p = localParts(date, timeZone);
  return zonedToUtc(p.year, p.month, p.day, 0, 0, timeZone);
}

export function isQuietHours(date: Date, timeZone: string, startHour: number, endHour: number): boolean {
  const h = localParts(date, timeZone).hour;
  if (startHour === endHour) return false;
  return startHour > endHour ? h >= startHour || h < endHour : h >= startHour && h < endHour;
}

/** First instant at or after `date` that is outside the quiet window. */
export function endOfQuietHours(date: Date, timeZone: string, startHour: number, endHour: number): Date {
  if (!isQuietHours(date, timeZone, startHour, endHour)) return date;
  const p = localParts(date, timeZone);
  let candidate = zonedToUtc(p.year, p.month, p.day, endHour, 0, timeZone);
  if (candidate.getTime() <= date.getTime()) candidate = zonedToUtc(p.year, p.month, p.day + 1, endHour, 0, timeZone);
  return candidate;
}

const RECURRENCE = /^(daily@(\d{2}):(\d{2})|weekly@(mon|tue|wed|thu|fri|sat|sun)@(\d{2}):(\d{2}))$/;

export function isValidRecurrence(rule: string): boolean {
  const m = RECURRENCE.exec(rule);
  if (!m) return false;
  const h = Number(m[2] ?? m[5]);
  const min = Number(m[3] ?? m[6]);
  return h <= 23 && min <= 59;
}

/** Next occurrence strictly after `after`, in the local zone. Rules: daily@HH:MM, weekly@mon@HH:MM. */
export function nextOccurrence(rule: string, after: Date, timeZone: string): Date {
  const m = RECURRENCE.exec(rule);
  if (!m || !isValidRecurrence(rule)) throw new Error(`invalid recurrence rule: ${rule}`);
  const isDaily = m[2] !== undefined;
  const hour = Number(m[2] ?? m[5]);
  const minute = Number(m[3] ?? m[6]);
  const weekday = isDaily ? null : WEEKDAYS.indexOf(m[4] as (typeof WEEKDAYS)[number]);
  const base = localParts(after, timeZone);
  for (let i = 0; i < 9; i++) {
    const c = zonedToUtc(base.year, base.month, base.day + i, hour, minute, timeZone);
    if (c.getTime() <= after.getTime()) continue;
    if (weekday !== null && localParts(c, timeZone).weekday !== weekday) continue;
    return c;
  }
  throw new Error(`could not compute next occurrence for ${rule}`);
}

export function formatLocal(date: Date, timeZone: string): string {
  const p = localParts(date, timeZone);
  return `${WEEKDAYS[p.weekday]} ${p.dateKey} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")} (${timeZone})`;
}

/** Compact local time for message stamps, e.g. "tue 2026-03-10 14:05". */
export function formatShort(date: Date, timeZone: string): string {
  const p = localParts(date, timeZone);
  return `${WEEKDAYS[p.weekday]} ${p.dateKey} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

export const minutes =(n: number): number => n * 60_000;
