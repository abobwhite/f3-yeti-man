/** A workout date is a regional calendar date, not an instant to shift between zones. */
export function displayWorkoutDate(isoDate: string) {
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
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(instant)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.month}-${parts.day}-${parts.year} @ ${parts.hour}:${parts.minute}:${parts.second} ${timezone}`;
}
