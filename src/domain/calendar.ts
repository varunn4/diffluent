import { DiffluentError } from './errors';

/**
 * Business-day arithmetic on ISO dates (YYYY-MM-DD, UTC, no time zone drift).
 *
 * The calendar is a business setting (M04 `calendar.businessDays`); nothing here chooses one.
 * When no calendar is configured, callers use `CONSERVATIVE_ALL_DAYS`, which treats every day as
 * a business day: an age limit expressed in business days is then reached no later than under any
 * real calendar (never lenient), and the result is flagged as measured without a calendar.
 */
export interface BusinessCalendar {
  /** Non-working weekdays, 0 = Sunday … 6 = Saturday. */
  readonly weekendDays: readonly number[];
  /** Non-working dates (YYYY-MM-DD). */
  readonly holidays: readonly string[];
}

export const CONSERVATIVE_ALL_DAYS: BusinessCalendar = Object.freeze({ weekendDays: [], holidays: [] });

/** Explicit fallback when no holiday calendar is configured (Swetha 2026-12-19 #1). */
export const WEEKDAYS_FALLBACK_CALENDAR: BusinessCalendar = Object.freeze({ weekendDays: [0, 6], holidays: [] });

/** Synthetic Indian banking calendar for demo organisation (Swetha 2026-12-19 #1). */
export const DEMO_INDIAN_BANKING_CALENDAR: BusinessCalendar = Object.freeze({
  weekendDays: [0, 6],
  holidays: ['2026-01-26', '2026-08-15', '2026-10-02', '2026-12-25'],
});

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
/** Guard against unbounded loops on absurd inputs (≈ 30 years). */
const MAX_SPAN_DAYS = 11_000;

export function parseIsoDate(value: string, field = 'date'): number {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) throw new DiffluentError('VALIDATION_ERROR', `${field} must be an ISO date (YYYY-MM-DD).`);
  const t = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== value) {
    throw new DiffluentError('VALIDATION_ERROR', `${field} is not a real calendar date: ${value}.`);
  }
  return t;
}

export function isoOf(t: number): string {
  return new Date(t).toISOString().slice(0, 10);
}

export function addCalendarDays(date: string, days: number): string {
  if (!Number.isSafeInteger(days)) throw new DiffluentError('VALIDATION_ERROR', 'days must be an integer.');
  return isoOf(parseIsoDate(date) + days * DAY_MS);
}

/** Whole calendar days from `from` to `to` (negative when `to` is earlier). */
export function calendarDaysBetween(from: string, to: string): number {
  return Math.round((parseIsoDate(to, 'to') - parseIsoDate(from, 'from')) / DAY_MS);
}

function validateCalendar(cal: BusinessCalendar): void {
  if (cal.weekendDays.length >= 7) throw new DiffluentError('VALIDATION_ERROR', 'A calendar needs at least one working weekday.');
  for (const d of cal.weekendDays) {
    if (!Number.isInteger(d) || d < 0 || d > 6) throw new DiffluentError('VALIDATION_ERROR', `Invalid weekday ${String(d)}.`);
  }
}

export function isBusinessDay(date: string, cal: BusinessCalendar): boolean {
  const t = parseIsoDate(date);
  return !cal.weekendDays.includes(new Date(t).getUTCDay()) && !cal.holidays.includes(date);
}

/** The date `n` business days after `date` (n ≥ 0); n = 0 returns `date` unchanged. */
export function addBusinessDays(date: string, n: number, cal: BusinessCalendar): string {
  validateCalendar(cal);
  if (!Number.isSafeInteger(n) || n < 0) throw new DiffluentError('VALIDATION_ERROR', 'Business days must be a non-negative integer.');
  let t = parseIsoDate(date);
  let left = n;
  let guard = 0;
  while (left > 0) {
    t += DAY_MS;
    if (++guard > MAX_SPAN_DAYS) throw new DiffluentError('VALIDATION_ERROR', 'Business-day span is too long.');
    if (isBusinessDay(isoOf(t), cal)) left--;
  }
  return isoOf(t);
}

/**
 * Business days elapsed from `from` to `to`: the number of business days d with from < d ≤ to.
 * 0 when `to` ≤ `from`. A rate dated Friday read on Monday (Sat/Sun weekend) is 1 business day old.
 */
export function businessDaysBetween(from: string, to: string, cal: BusinessCalendar): number {
  validateCalendar(cal);
  const a = parseIsoDate(from, 'from');
  const b = parseIsoDate(to, 'to');
  if (b <= a) return 0;
  if ((b - a) / DAY_MS > MAX_SPAN_DAYS) throw new DiffluentError('VALIDATION_ERROR', 'Business-day span is too long.');
  let count = 0;
  for (let t = a + DAY_MS; t <= b; t += DAY_MS) if (isBusinessDay(isoOf(t), cal)) count++;
  return count;
}
