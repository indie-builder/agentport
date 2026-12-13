export interface ParsedCron {
  minutes: ReadonlySet<number>;
  minuteList: readonly number[];
  hours: ReadonlySet<number>;
  hourList: readonly number[];
  daysOfMonth: ReadonlySet<number>;
  daysOfMonthWildcard: boolean;
  months: ReadonlySet<number>;
  monthList: readonly number[];
  daysOfWeek: ReadonlySet<number>;
  daysOfWeekWildcard: boolean;
}

const MONTH_ALIASES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const DOW_ALIASES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const MAX_STEPS = 20_000;
const MAX_LOOKAHEAD_MS = 5 * 366 * 86_400_000;

function parseAtom(token: string, min: number, max: number, aliases?: Record<string, number>): number | null {
  const norm = token.trim().toLowerCase();
  if (!norm) return null;
  if (aliases && Object.hasOwn(aliases, norm)) return aliases[norm] ?? null;
  if (!/^\d+$/.test(norm)) return null;
  const n = Number(norm);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

function parseField(
  raw: string,
  min: number,
  max: number,
  options?: { aliases?: Record<string, number>; wrapSevenToZero?: boolean },
): { values: Set<number>; list: number[]; wildcard: boolean } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const values = new Set<number>();
  const parts = trimmed.split(',');
  for (const part of parts) {
    if (!part) return null;
    const slashParts = part.split('/');
    if (slashParts.length > 2) return null;
    const rangeStr = slashParts[0] ?? '';
    const stepStr = slashParts[1];
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) return null;
      step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0) return null;
    }

    let start: number;
    let end: number;
    if (rangeStr === '*') {
      start = min;
      end = max;
    } else if (rangeStr.includes('-')) {
      const bounds = rangeStr.split('-');
      if (bounds.length !== 2) return null;
      const a = parseAtom(bounds[0] ?? '', min, max, options?.aliases);
      const b = parseAtom(bounds[1] ?? '', min, max, options?.aliases);
      if (a === null || b === null || a > b) return null;
      start = a;
      end = b;
    } else {
      const a = parseAtom(rangeStr, min, max, options?.aliases);
      if (a === null) return null;
      start = a;
      end = stepStr !== undefined ? max : a;
    }

    for (let v = start; v <= end; v += step) {
      values.add(options?.wrapSevenToZero && v === 7 ? 0 : v);
    }
  }
  if (values.size === 0) return null;
  const list = [...values].sort((a, b) => a - b);
  return { values, list, wildcard: trimmed === '*' };
}

export function parseCronExpression(expr: string): ParsedCron | null {
  const fields = expr.trim().split(/\s+/).filter(Boolean);
  if (fields.length !== 5) return null;
  const min = parseField(fields[0] ?? '', 0, 59);
  const hour = parseField(fields[1] ?? '', 0, 23);
  const dom = parseField(fields[2] ?? '', 1, 31);
  const month = parseField(fields[3] ?? '', 1, 12, { aliases: MONTH_ALIASES });
  const dow = parseField(fields[4] ?? '', 0, 7, { aliases: DOW_ALIASES, wrapSevenToZero: true });
  if (!min || !hour || !dom || !month || !dow) return null;
  return {
    minutes: min.values,
    minuteList: min.list,
    hours: hour.values,
    hourList: hour.list,
    daysOfMonth: dom.values,
    daysOfMonthWildcard: dom.wildcard,
    months: month.values,
    monthList: month.list,
    daysOfWeek: dow.values,
    daysOfWeekWildcard: dow.wildcard,
  };
}

function dayMatches(cron: ParsedCron, dayOfMonth: number, dayOfWeek: number): boolean {
  const domMatch = cron.daysOfMonth.has(dayOfMonth);
  const dowMatch = cron.daysOfWeek.has(dayOfWeek);
  if (cron.daysOfMonthWildcard && cron.daysOfWeekWildcard) return true;
  if (cron.daysOfMonthWildcard) return dowMatch;
  if (cron.daysOfWeekWildcard) return domMatch;
  return domMatch || dowMatch;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  weekday: number;
  hour: number;
  minute: number;
}

const zonedFormatCache = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timeZone: string): Intl.DateTimeFormat | null {
  const cached = zonedFormatCache.get(timeZone);
  if (cached) return cached;
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      weekday: 'short',
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    });
    zonedFormatCache.set(timeZone, fmt);
    return fmt;
  } catch {
    return null;
  }
}

function getZonedParts(ms: number, fmt: Intl.DateTimeFormat): ZonedParts {
  const parts = fmt.formatToParts(new Date(ms));
  let year = 0;
  let month = 0;
  let day = 0;
  let weekday = 0;
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'weekday') weekday = WEEKDAY_INDEX[p.value] ?? 0;
    else if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'minute') minute = Number(p.value);
  }
  return { year, month, day, weekday, hour, minute };
}

function zonedWallToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  fmt: Intl.DateTimeFormat,
): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const p1 = getZonedParts(guess, fmt);
  const offset1 = Date.UTC(p1.year, p1.month - 1, p1.day, p1.hour, p1.minute) - guess;
  const refined = guess - offset1;
  const p2 = getZonedParts(refined, fmt);
  const offset2 = Date.UTC(p2.year, p2.month - 1, p2.day, p2.hour, p2.minute) - refined;
  return guess - offset2;
}

function computeLocalRuns(cron: ParsedCron, startMs: number, count: number): Date[] {
  const limitMs = startMs + MAX_LOOKAHEAD_MS;
  const d = new Date(startMs);
  const out: Date[] = [];
  for (let steps = 0; steps < MAX_STEPS && out.length < count && d.getTime() <= limitMs; steps += 1) {
    const month = d.getMonth() + 1;
    if (!cron.months.has(month)) {
      const nextMonth = cron.monthList.find((m) => m > month);
      if (nextMonth !== undefined) d.setFullYear(d.getFullYear(), nextMonth - 1, 1);
      else d.setFullYear(d.getFullYear() + 1, (cron.monthList[0] ?? 1) - 1, 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(cron, d.getDate(), d.getDay())) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    const hour = d.getHours();
    if (!cron.hours.has(hour)) {
      const nextHour = cron.hourList.find((h) => h > hour);
      if (nextHour !== undefined) d.setHours(nextHour, cron.minuteList[0] ?? 0, 0, 0);
      else {
        d.setDate(d.getDate() + 1);
        d.setHours(0, 0, 0, 0);
      }
      continue;
    }
    const minute = d.getMinutes();
    if (!cron.minutes.has(minute)) {
      const nextMin = cron.minuteList.find((m) => m > minute);
      if (nextMin !== undefined) d.setMinutes(nextMin, 0, 0);
      else d.setHours(hour + 1, 0, 0, 0);
      continue;
    }
    out.push(new Date(d.getTime()));
    d.setMinutes(minute + 1, 0, 0);
  }
  return out;
}

function computeZonedRuns(cron: ParsedCron, startMs: number, count: number, fmt: Intl.DateTimeFormat): Date[] {
  const limitMs = startMs + MAX_LOOKAHEAD_MS;
  let ms = startMs;
  const out: Date[] = [];
  const advanceTo = (target: number) => (target > ms ? target : ms + 60_000);
  for (let steps = 0; steps < MAX_STEPS && out.length < count && ms <= limitMs; steps += 1) {
    const p = getZonedParts(ms, fmt);
    if (!cron.months.has(p.month)) {
      const nextMonth = cron.monthList.find((m) => m > p.month);
      const target =
        nextMonth !== undefined
          ? zonedWallToUtcMs(p.year, nextMonth, 1, 0, 0, fmt)
          : zonedWallToUtcMs(p.year + 1, cron.monthList[0] ?? 1, 1, 0, 0, fmt);
      ms = advanceTo(target);
      continue;
    }
    if (!dayMatches(cron, p.day, p.weekday)) {
      ms = advanceTo(zonedWallToUtcMs(p.year, p.month, p.day + 1, 0, 0, fmt));
      continue;
    }
    if (!cron.hours.has(p.hour)) {
      const nextHour = cron.hourList.find((h) => h > p.hour);
      const target =
        nextHour !== undefined
          ? zonedWallToUtcMs(p.year, p.month, p.day, nextHour, cron.minuteList[0] ?? 0, fmt)
          : zonedWallToUtcMs(p.year, p.month, p.day + 1, 0, 0, fmt);
      ms = advanceTo(target);
      continue;
    }
    if (!cron.minutes.has(p.minute)) {
      const nextMin = cron.minuteList.find((m) => m > p.minute);
      ms =
        nextMin !== undefined
          ? ms + (nextMin - p.minute) * 60_000
          : advanceTo(zonedWallToUtcMs(p.year, p.month, p.day, p.hour + 1, 0, fmt));
      continue;
    }
    out.push(new Date(ms));
    ms += 60_000;
  }
  return out;
}

export function getNextCronRuns(expr: string, count = 3, options?: { from?: Date; timeZone?: string }): Date[] | null {
  const cron = parseCronExpression(expr);
  if (!cron) return null;
  if (count <= 0) return [];
  const base = options?.from ?? new Date();
  if (Number.isNaN(base.getTime())) return null;
  const startMs = Math.floor(base.getTime() / 60_000) * 60_000 + 60_000;
  if (options?.timeZone) {
    const fmt = getZonedFormatter(options.timeZone);
    if (!fmt) return null;
    return computeZonedRuns(cron, startMs, count, fmt);
  }
  return computeLocalRuns(cron, startMs, count);
}

export function formatCronRunTime(date: Date, timeZone?: string): string {
  const opts: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    ...(timeZone ? { timeZone } : {}),
  };
  try {
    return new Intl.DateTimeFormat('zh-CN', opts).format(date);
  } catch {
    return new Intl.DateTimeFormat('zh-CN', { ...opts, timeZone: undefined }).format(date);
  }
}
