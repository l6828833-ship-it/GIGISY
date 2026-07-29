/**
 * Calendar date mathematics.
 *
 * All arithmetic uses UTC. Local-time `Date` construction is a genuine hazard
 * here: `new Date(2026, 0, 1)` in a UTC+13 timezone is 2025-12-31T11:00Z, so a
 * month grid built from local dates can be off by one day for users in some
 * regions. Since these PDFs are generated once and sold to buyers worldwide, a
 * silent off-by-one would ship a wrong calendar. UTC removes the class of bug
 * entirely.
 */

export type WeekStart = 0 | 1; // 0 = Sunday, 1 = Monday

export const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;

export const DAY_NAMES_LONG = [
  'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday',
] as const;

export const DAY_NAMES_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
export const DAY_NAMES_MIN = ['S', 'M', 'T', 'W', 'T', 'F', 'S'] as const;

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  // Day 0 of the following month is the last day of this one.
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Weekday of the 1st of the month. 0 = Sunday. */
export function firstWeekday(year: number, month: number): number {
  return new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
}

/** Day-name headers rotated for the chosen week start. */
export function weekdayHeaders(
  weekStart: WeekStart,
  style: 'long' | 'short' | 'min' = 'short',
): string[] {
  const source =
    style === 'long' ? DAY_NAMES_LONG : style === 'min' ? DAY_NAMES_MIN : DAY_NAMES_SHORT;
  return Array.from({ length: 7 }, (_, i) => source[(i + weekStart) % 7]!);
}

export interface MonthGrid {
  year: number;
  /** 1-12. */
  month: number;
  monthName: string;
  weekStart: WeekStart;
  /** Rows of 7 cells; `null` is a leading or trailing blank. */
  weeks: Array<Array<number | null>>;
  rowCount: number;
  dayCount: number;
}

/**
 * Builds the week rows for a month.
 *
 * Row count is computed rather than fixed at 6. A fixed six-row grid wastes a
 * fifth of the page on most months and looks obviously wrong on a February that
 * starts on the week-start day (28 days, exactly 4 rows). Variable rows mean
 * each month fills its page properly.
 */
export function monthGrid(
  year: number,
  month: number,
  weekStart: WeekStart = 0,
): MonthGrid {
  const total = daysInMonth(year, month);
  const first = firstWeekday(year, month);
  const offset = (first - weekStart + 7) % 7;
  const rowCount = Math.ceil((offset + total) / 7);

  const weeks: Array<Array<number | null>> = [];
  let day = 1 - offset;
  for (let row = 0; row < rowCount; row++) {
    const week: Array<number | null> = [];
    for (let col = 0; col < 7; col++) {
      week.push(day >= 1 && day <= total ? day : null);
      day++;
    }
    weeks.push(week);
  }

  return {
    year,
    month,
    monthName: MONTH_NAMES[month - 1]!,
    weekStart,
    weeks,
    rowCount,
    dayCount: total,
  };
}

/** Every month of a calendar year. */
export function yearGrids(year: number, weekStart: WeekStart = 0): MonthGrid[] {
  return Array.from({ length: 12 }, (_, i) => monthGrid(year, i + 1, weekStart));
}

/**
 * Months of an academic year, e.g. August 2026 through July 2027.
 *
 * Worth a dedicated function because school-year products are a distinct and
 * well-populated Etsy niche — the sample corpus contains one — and their month
 * range crosses a year boundary, which is exactly the kind of thing that gets
 * hardcoded wrong.
 */
export function academicYearGrids(
  startYear: number,
  startMonth = 8,
  monthCount = 12,
  weekStart: WeekStart = 0,
): MonthGrid[] {
  const out: MonthGrid[] = [];
  for (let i = 0; i < monthCount; i++) {
    const absolute = startMonth - 1 + i;
    const year = startYear + Math.floor(absolute / 12);
    const month = (absolute % 12) + 1;
    out.push(monthGrid(year, month, weekStart));
  }
  return out;
}

export interface WeekSpan {
  /** ISO date strings for the seven days, in display order. */
  dates: string[];
  /** Day-of-month numbers, in display order. */
  days: number[];
  /** Month names spanned, e.g. ["June", "July"] when the week crosses over. */
  months: string[];
  label: string;
}

/** The seven days of the week containing `date`, honouring `weekStart`. */
export function weekSpan(date: Date, weekStart: WeekStart = 0): WeekSpan {
  const start = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
  const shift = (start.getUTCDay() - weekStart + 7) % 7;
  start.setUTCDate(start.getUTCDate() - shift);

  const dates: string[] = [];
  const days: number[] = [];
  const months: string[] = [];

  for (let i = 0; i < 7; i++) {
    const day = new Date(start);
    day.setUTCDate(start.getUTCDate() + i);
    dates.push(day.toISOString().slice(0, 10));
    days.push(day.getUTCDate());
    const name = MONTH_NAMES[day.getUTCMonth()]!;
    if (!months.includes(name)) months.push(name);
  }

  const first = new Date(dates[0]!);
  const last = new Date(dates[6]!);
  const label =
    months.length === 1
      ? `${months[0]} ${first.getUTCDate()}-${last.getUTCDate()}, ${first.getUTCFullYear()}`
      : `${months[0]} ${first.getUTCDate()} - ${months[1]} ${last.getUTCDate()}, ${last.getUTCFullYear()}`;

  return { dates, days, months, label };
}

/** All week-start dates in a year, for weekly-planner products. */
export function yearWeeks(year: number, weekStart: WeekStart = 0): WeekSpan[] {
  const out: WeekSpan[] = [];
  const cursor = new Date(Date.UTC(year, 0, 1));
  // Step back to the week containing 1 January.
  cursor.setUTCDate(cursor.getUTCDate() - ((cursor.getUTCDay() - weekStart + 7) % 7));

  while (true) {
    const span = weekSpan(cursor, weekStart);
    // Stop once the week starts in the following year.
    if (new Date(span.dates[0]!).getUTCFullYear() > year) break;
    out.push(span);
    cursor.setUTCDate(cursor.getUTCDate() + 7);
    if (out.length > 54) break; // Defensive: a year has at most 53-54 weeks.
  }
  return out;
}

/**
 * Fixed public holidays, as month/day pairs.
 *
 * Deliberately only the date-fixed ones. Easter, Thanksgiving and the various
 * "first Monday in" holidays need per-country rule engines, and shipping a
 * calendar that marks Thanksgiving on the wrong Thursday is worse than not
 * marking it at all. Extend per locale when you need moveable feasts.
 */
export const FIXED_HOLIDAYS_US: Array<{ month: number; day: number; name: string }> = [
  { month: 1, day: 1, name: "New Year's Day" },
  { month: 2, day: 14, name: "Valentine's Day" },
  { month: 3, day: 17, name: "St Patrick's Day" },
  { month: 6, day: 19, name: 'Juneteenth' },
  { month: 7, day: 4, name: 'Independence Day' },
  { month: 10, day: 31, name: 'Halloween' },
  { month: 11, day: 11, name: 'Veterans Day' },
  { month: 12, day: 24, name: 'Christmas Eve' },
  { month: 12, day: 25, name: 'Christmas Day' },
  { month: 12, day: 31, name: "New Year's Eve" },
];

export function holidaysFor(
  month: number,
  holidays = FIXED_HOLIDAYS_US,
): Map<number, string> {
  const map = new Map<number, string>();
  for (const h of holidays) {
    if (h.month === month) map.set(h.day, h.name);
  }
  return map;
}

/** Formats a year span for titles: 2026 or 2026-2027. */
export function yearLabel(grids: MonthGrid[]): string {
  const years = [...new Set(grids.map((g) => g.year))].sort();
  return years.length > 1 ? `${years[0]}-${years[years.length - 1]}` : String(years[0] ?? '');
}
