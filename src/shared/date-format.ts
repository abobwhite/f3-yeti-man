/** A workout date is a regional calendar date, not an instant to shift between zones. */
export function displayWorkoutDate(isoDate: string | undefined) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return isoDate ?? '—';
  const [year, month, day] = isoDate.split('-');
  return `${month}-${day}-${year}`;
}
export function displayRegionalTimestamp(instant: Date, timezone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(instant)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.month}-${parts.day}-${parts.year} @ ${parts.hour}:${parts.minute} ${timezone}`;
}

/** Display only: keep ISO dates/times unchanged in persistence and Slack control values. */
export function displayTime(time: string, timezone?: string) {
  if (/^\d{4}-\d{2}-\d{2}T/.test(time) && Number.isFinite(Date.parse(time)))
    return displayRegionalTimestamp(new Date(time), timezone ?? 'UTC');
  const match = /^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(time);
  const label = match ? `${match[1].padStart(2, '0')}:${match[2]}` : time;
  return `${label}${timezone ? ` ${timezone}` : ''}`;
}
export function displayPoints(value: number | string, qualifier?: 'AO' | 'total') {
  return `${value} ${qualifier ? `${qualifier} ` : ''}point${Math.abs(Number(value)) === 1 ? '' : 's'}`;
}
export const displayDates = (text: string) =>
  text.replace(/\b\d{4}-\d{2}-\d{2}\b/g, (date) => displayWorkoutDate(date));
