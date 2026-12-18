import { TIMEZONE } from './config.js';

/**
 * @typedef {{ year: number, month: number, day: number }} DateParts  month is 1-12
 */

const UKRAINIAN_MONTHS = Object.freeze({
  січня: 1,
  лютого: 2,
  березня: 3,
  квітня: 4,
  травня: 5,
  червня: 6,
  липня: 7,
  серпня: 8,
  вересня: 9,
  жовтня: 10,
  листопада: 11,
  грудня: 12,
});

const formatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIMEZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

function partsAt(ms) {
  const out = {};
  for (const { type, value } of formatter.formatToParts(ms)) {
    if (type !== 'literal') out[type] = Number(value);
  }
  return out;
}

/** Kyiv UTC offset (ms) at the given instant — DST-aware. */
function offsetAt(ms) {
  const p = partsAt(ms);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Convert a Kyiv wall-clock time to a UTC epoch (ms). */
function localToUtcMs({ year, month, day, hour = 0, minute = 0 }) {
  const local = Date.UTC(year, month - 1, day, hour, minute);
  const guess = local - offsetAt(local);
  return local - offsetAt(guess);
}

/** Validate that converting a Kyiv wall-clock time round-trips cleanly. */
function validatedLocalIso({ year, month, day, hour, minute }) {
  const ms = localToUtcMs({ year, month, day, hour, minute });
  const back = partsAt(ms);
  const valid =
    back.year === year &&
    back.month === month &&
    back.day === day &&
    back.hour === hour &&
    back.minute === minute;
  return valid ? new Date(ms).toISOString() : null;
}

/** @param {Date} date @returns {DateParts} calendar date in Kyiv */
export function toKyivDate(date) {
  const { year, month, day } = partsAt(date.getTime());
  return { year, month, day };
}

/** @param {DateParts} date @param {number} days @returns {DateParts} */
export function addDays({ year, month, day }, days) {
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** @param {DateParts} a @param {DateParts} b */
export function sameDate(a, b) {
  return a.year === b.year && a.month === b.month && a.day === b.day;
}

/** Unix timestamp (seconds) of 00:00 Kyiv time on the given date. */
export function kyivMidnightTimestamp(date) {
  return Math.floor(localToUtcMs(date) / 1000);
}

/**
 * Parse "DD.MM.YYYY HH:MM" (Kyiv wall-clock) into an ISO-8601 UTC string.
 * @param {string} text
 * @returns {string | null} null if the text is not a valid date-time
 */
export function parseSiteDateTime(text) {
  const m = /(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2})/.exec(text ?? '');
  if (!m) return null;
  const [day, month, year, hour, minute] = m.slice(1).map(Number);
  return validatedLocalIso({ year, month, day, hour, minute });
}

/**
 * Parse "DD.MM.YYYY" into validated DateParts.
 * @param {string} text
 * @returns {DateParts | null}
 */
export function parseDateOnly(text) {
  const m = /(\d{2})\.(\d{2})\.(\d{4})/.exec(text ?? '');
  if (!m) return null;
  const [day, month, year] = m.slice(1).map(Number);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() + 1 !== month || d.getUTCDate() !== day) {
    return null;
  }
  return { year, month, day };
}

/**
 * Parse an ISO-8601 date-time string into a normalized UTC ISO string.
 * @param {string | null | undefined} text
 * @returns {string | null}
 */
export function parseIsoDateTime(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const d = new Date(text.trim());
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Parse Ukrainian "18 грудня о 17:03" (without year, Kyiv wall-clock) into an ISO UTC string.
 * Infers the year from `referenceDate`, handling Dec/Jan year boundaries.
 *
 * @param {string} text
 * @param {DateParts} referenceDate
 * @returns {string | null}
 */
export function parseUkrainianDayTime(text, referenceDate) {
  const m = /(\d{1,2})\s+([а-яіїєґ]+)\s+о\s+(\d{1,2}):(\d{2})/i.exec(text ?? '');
  if (!m) return null;
  const day = Number(m[1]);
  const month = UKRAINIAN_MONTHS[m[2].toLowerCase()];
  const hour = Number(m[3]);
  const minute = Number(m[4]);
  if (!month) return null;

  let year = referenceDate.year;
  if (month === 12 && referenceDate.month === 1) year -= 1;
  else if (month === 1 && referenceDate.month === 12) year += 1;

  return validatedLocalIso({ year, month, day, hour, minute });
}

/**
 * Convert an ISO timestamp to Kyiv minutes from midnight (0..1440) on `date`.
 * Returns null if the instant falls outside [00:00, 24:00] of `date`.
 *
 * @param {string} iso
 * @param {DateParts} date
 * @returns {number | null}
 */
export function kyivMinutesOnDate(iso, date) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const p = partsAt(ms);
  if (sameDate(p, date)) return p.hour * 60 + p.minute;
  if (sameDate(p, addDays(date, 1)) && p.hour === 0 && p.minute === 0) return 1440;
  return null;
}

/** Format an instant as the site's "DD.MM.YYYY HH:MM" in Kyiv wall-clock time. */
export function formatSiteDateTime(iso) {
  const p = partsAt(new Date(iso).getTime());
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(p.day)}.${pad(p.month)}.${p.year} ${pad(p.hour)}:${pad(p.minute)}`;
}
