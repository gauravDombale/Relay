/** Short and exact enough to compare: 0.4 s, 12.3 s, 4 min 5 s, 2 h 3 min. */
export function duration(ms: number): string {
  const seconds = Math.max(0, ms) / 1_000;
  if (seconds < 59.95) return `${seconds.toFixed(1)} s`;
  const whole = Math.round(seconds);
  if (whole < 3_600) return `${Math.floor(whole / 60)} min ${whole % 60} s`;
  const minutes = Math.round(whole / 60);
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1_800, 3_600, 7_200, 14_400, 43_200];

/** Round positions from 0 up to `spanMs`, at most `most` of them after zero. */
export function ticks(spanMs: number, most = 6): number[] {
  const days = Math.ceil(spanMs / 86_400_000 / most) * 86_400;
  const step = (steps.find((seconds) => spanMs / 1_000 / seconds <= most) ?? days) * 1_000;
  return Array.from({ length: Math.floor(spanMs / step) + 1 }, (_, index) => index * step);
}

/** Labels for ticks: 0, 30 s, 5 min, 2 h. */
export function tickLabel(ms: number): string {
  const seconds = ms / 1_000;
  if (seconds === 0) return '0';
  if (seconds < 60) return `${seconds} s`;
  const minutes = seconds / 60;
  if (seconds < 3_600)
    return `${Math.floor(minutes)} min${seconds % 60 ? ` ${seconds % 60} s` : ''}`;
  return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
}

const units = ['bytes', 'kB', 'MB', 'GB', 'TB'];

/** 512 bytes, 1.5 kB, 20 MB. */
export function bytes(count: number): string {
  let value = count;
  let unit = 0;
  while (value >= 999.5 && unit < units.length - 1) {
    value /= 1_000;
    unit += 1;
  }
  const digits = unit === 0 || value >= 99.95 ? 0 : 1;
  return `${Number(value.toFixed(digits))} ${units[unit] ?? ''}`;
}

/** A moment on the clocks of a time zone, or undefined if this browser does not know the zone. */
export function timeIn(at: string, timeZone: string, language?: string): string | undefined {
  try {
    const style = { dateStyle: 'medium', timeStyle: 'short' } as const;
    return new Date(at).toLocaleString(language, { ...style, timeZone });
  } catch {
    return undefined;
  }
}
