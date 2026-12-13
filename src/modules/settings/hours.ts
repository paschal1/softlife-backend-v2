/** Opening-hours arithmetic, in minutes after local midnight. Pure. */

export interface DayHours {
  weekday: number;
  /** 'HH:MM' or 'HH:MM:SS' */
  opensAt: string;
  closesAt: string;
}

export function minutesOf(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

export function closesAfterMidnight(day: DayHours): boolean {
  return minutesOf(day.closesAt) < minutesOf(day.opensAt);
}

/**
 * Is a till that's still open now "left open after closing"? True once today's closing time
 * plus the branch's buffer has passed. Days closing after midnight are judged on the next day,
 * by yesterday's entry.
 */
export function isPastClosing(
  now: { weekday: number; minutes: number },
  hours: DayHours[],
  bufferMinutes: number,
): boolean {
  const yesterday = hours.find((h) => h.weekday === (now.weekday + 6) % 7);
  if (yesterday && closesAfterMidnight(yesterday)) {
    const limit = minutesOf(yesterday.closesAt) + bufferMinutes;
    if (now.minutes < minutesOf(yesterday.opensAt)) return now.minutes >= limit;
  }
  const today = hours.find((h) => h.weekday === now.weekday);
  if (!today || closesAfterMidnight(today)) return false; // closed all day, or closing is tomorrow
  return now.minutes >= minutesOf(today.closesAt) + bufferMinutes;
}

/** Validates a full week sent by the settings page. Returns an error message or null. */
export function hoursError(days: DayHours[]): string | null {
  const seen = new Set<number>();
  for (const d of days) {
    if (!Number.isInteger(d.weekday) || d.weekday < 0 || d.weekday > 6) return 'weekday must be 0 (Sunday) to 6 (Saturday)';
    if (seen.has(d.weekday)) return 'Each day can appear only once';
    seen.add(d.weekday);
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(d.opensAt) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(d.closesAt)) return 'Times must be HH:MM (24-hour)';
    if (d.opensAt === d.closesAt) return 'Opening and closing times must differ';
  }
  return null;
}
