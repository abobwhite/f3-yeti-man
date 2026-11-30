import { plainText } from './slack-blocks.ts';

export const quarterHours = Array.from({ length: 96 }, (_, i) => {
  const h = Math.floor(i / 4),
    m = (i % 4) * 15;
  return {
    value: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
    label: `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`,
  };
});
const timePattern = /^(\d{1,2}):(\d{2})\s*(am|pm)?$/i;
function normalizeTime(input: string): string | undefined {
  const match = timePattern.exec(input.trim());
  if (!match) return;
  let hour = Number(match[1]);
  const minute = Number(match[2]),
    meridiem = match[3]?.toLowerCase();
  if (minute > 59 || (meridiem ? hour < 1 || hour > 12 : hour > 23)) return;
  if (meridiem) hour = (hour % 12) + (meridiem === 'pm' ? 12 : 0);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}
export function timeOption(input: string) {
  const value = normalizeTime(input);
  if (!value) return;
  const [h, m] = value.split(':').map(Number);
  return {
    text: plainText(`${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`),
    value,
  };
}
/** Show quarter hours by default; a valid typed time remains selectable without rounding. */
export function timeSuggestions(query: string, current = '') {
  const q = query.trim().toLowerCase();
  const custom = timeOption(q || current);
  if (q && timePattern.test(q) && !custom) return [];
  const choices = quarterHours
    .filter((c) => !q || c.label.toLowerCase().includes(q) || c.value.includes(q))
    .map((c) => ({ text: plainText(c.label), value: c.value }));
  if (custom && !choices.some((c) => c.value === custom.value)) choices.unshift(custom);
  return choices;
}
