export const OPERATIONAL_TIME_ZONE = 'Asia/Riyadh';

/**
 * Today as 'YYYY-MM-DD' in the operational time zone, matching the server's `operationalDate()`.
 * `new Date().toISOString()` is the UTC day, which is still yesterday between 00:00 and 03:00 in Riyadh.
 */
export function operationalToday(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: OPERATIONAL_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}
