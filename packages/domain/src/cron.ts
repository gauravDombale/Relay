import { ProblemList, type Result } from './problems.ts';

/**
 * Five fields: minute, hour, day of the month, month and day of the week. A field is `*`, a
 * number, a range such as `1-5`, a step such as `8-18/2`, or a list of these.
 * Months and weekdays may have English names. 0 and 7 both mean Sunday.
 */
export interface Cron {
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly weekdays: ReadonlySet<number>;
  /**
   * As in Unix cron: if neither day field starts with `*`, a day needs to match only one of them.
   * So `0 9 1 * mon` means the first of each month, and also every Monday.
   */
  readonly eitherDay: boolean;
}

interface Field {
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly names?: readonly string[];
}

const months = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
const weekdays = 'sun mon tue wed thu fri sat'.split(' ');
const fields = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of the month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: months },
  { name: 'day of the week', min: 0, max: 7, names: weekdays },
] as const satisfies readonly Field[];
const maxLength = 200;
/** 29 February on a given weekday comes back after 28 years, or 40 around the year 2100. */
const searchDays = 41 * 366;

function readNumber(text: string, field: Field): number | undefined {
  const named = field.names?.indexOf(text.toLowerCase()) ?? -1;
  if (named >= 0) return named + field.min;
  if (!/^\d{1,2}$/.test(text)) return undefined;
  const value = Number(text);
  return value >= field.min && value <= field.max ? value : undefined;
}

function readPart(part: string, field: Field): readonly number[] | undefined {
  const [range = '', stepText, ...rest] = part.split('/');
  const step = stepText === undefined ? 1 : /^\d{1,2}$/.test(stepText) ? Number(stepText) : 0;
  if (rest.length > 0 || step < 1) return undefined;
  const [fromText = '', toText, ...more] = range === '*' ? [] : range.split('-');
  let from: number | undefined = field.min;
  let to: number | undefined = field.name === 'day of the week' ? 6 : field.max;
  if (range !== '*') {
    // A step after a single number means different things in different programs.
    if (more.length > 0 || (toText === undefined && stepText !== undefined)) return undefined;
    from = readNumber(fromText, field);
    to = toText === undefined ? from : readNumber(toText, field);
  }
  if (from === undefined || to === undefined || from > to) return undefined;
  const values: number[] = [];
  for (let value = from; value <= to; value += step) values.push(value);
  return values;
}

/** Checks an expression. One that can never match, such as 30 February, is refused too. */
export function parseCron(text: string, path = 'cron'): Result<Cron> {
  const problems = new ProblemList();
  const failed = (): Result<Cron> => ({ ok: false, problems: problems.toArray() });
  const parts = text.length > maxLength ? [] : text.trim().split(/[ \t]+/);
  if (parts.length !== fields.length) {
    const names = 'minute, hour, day of the month, month and day of the week';
    problems.add('INVALID_VALUE', path, `must have five fields: ${names}`);
    return failed();
  }
  const [minute, hour, day, month, weekday] = fields.map((field, index) => {
    const values = (parts[index] ?? '').split(',').map((part) => readPart(part, field));
    const known = values.filter((value) => value !== undefined);
    if (known.length < values.length) {
      const range = `${field.min} to ${field.max}`;
      problems.add('INVALID_VALUE', path, `the ${field.name} is not valid. It goes from ${range}`);
    }
    return [...new Set(known.flat())].sort((a, b) => a - b);
  });
  if (!problems.isEmpty() || !minute || !hour || !day || !month || !weekday) return failed();
  const cron: Cron = {
    minutes: minute,
    hours: hour,
    days: new Set(day),
    months: new Set(month),
    weekdays: new Set(weekday.map((value) => value % 7)),
    eitherDay: !parts[2]?.startsWith('*') && !parts[4]?.startsWith('*'),
  };
  if (nextTime(cron, 'UTC', 0) === undefined) {
    problems.add('INVALID_VALUE', path, 'describes a date that does not exist');
    return failed();
  }
  return { ok: true, value: cron };
}

/** The usual name of an IANA time zone, or undefined. Fixed offsets such as +02:00 are refused. */
export function findTimeZone(name: string): string | undefined {
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(name) || name.length > 64) {
    return undefined;
  }
  try {
    return Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(name).timeZoneId;
  } catch {
    return undefined;
  }
}

function matchesDay(cron: Cron, date: Temporal.PlainDate): boolean {
  if (!cron.months.has(date.month)) return false;
  const day = cron.days.has(date.day);
  const weekday = cron.weekdays.has(date.dayOfWeek % 7);
  return cron.eitherDay ? day || weekday : day && weekday;
}

/**
 * When a local time happens. If the clocks go forward over it, that is the first moment after the
 * gap. If they go back and it happens twice, that is the first time.
 */
function instantOf(local: Temporal.PlainDateTime, timeZone: string): number {
  const early = local.toZonedDateTime(timeZone, { disambiguation: 'earlier' });
  if (early.toPlainDateTime().equals(local)) return early.epochMilliseconds;
  return (early.getTimeZoneTransition('next') ?? early).epochMilliseconds;
}

/**
 * The times of one day never go down, also when the clocks change. So this can look for the first
 * one after `limit` by halving. Returns the times before and after that point.
 */
function around(
  cron: Cron,
  timeZone: string,
  date: Temporal.PlainDate,
  limit: number,
): { readonly last: number | undefined; readonly next: number | undefined } {
  const { hours, minutes } = cron;
  const timeAt = (index: number): number | undefined => {
    const hour = hours[Math.floor(index / minutes.length)];
    const minute = minutes[index % minutes.length];
    if (hour === undefined || minute === undefined) return undefined;
    return instantOf(date.toPlainDateTime({ hour, minute }), timeZone);
  };
  let low = 0;
  let high = hours.length * minutes.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((timeAt(middle) ?? Infinity) > limit) high = middle;
    else low = middle + 1;
  }
  return { last: low === 0 ? undefined : timeAt(low - 1), next: timeAt(low) };
}

function search(
  cron: Cron,
  timeZone: string,
  limit: number,
  direction: 1 | -1,
): number | undefined {
  const local = Temporal.Instant.fromEpochMilliseconds(limit).toZonedDateTimeISO(timeZone);
  // One day early, because clocks that change at midnight can put a time on the neighbouring day.
  let date = local.toPlainDate().subtract({ days: direction });
  for (let count = 0; count < searchDays; count += 1) {
    if (matchesDay(cron, date)) {
      const found = around(cron, timeZone, date, limit);
      const time = direction === 1 ? found.next : found.last;
      if (time !== undefined) return time;
    }
    date = date.add({ days: direction });
  }
  return undefined;
}

/** The first time after `after`. Times are milliseconds since 1970 in UTC. */
export const nextTime = (cron: Cron, timeZone: string, after: number): number | undefined =>
  search(cron, timeZone, after, 1);

/** The last time that is not after `at`. */
export const latestTime = (cron: Cron, timeZone: string, at: number): number | undefined =>
  search(cron, timeZone, at, -1);
