import * as cheerio from 'cheerio';
import { DataValidationError, LayoutChangedError } from './errors.js';
import { offRangesToIntervals, parseClock } from './slots.js';
import {
  addDays,
  kyivMidnightTimestamp,
  parseIsoDateTime,
  parseShortDateTime,
  parseSiteDateTime,
  parseTimeOnDate,
  parseUkrainianDateOnly,
  parseUkrainianDayTime,
  sameDate,
  toKyivDate,
} from './time.js';

/**
 * Selectors and text patterns for HTML sources. Keep them here so a layout
 * change is a single-file fix.
 */
export const SELECTORS = Object.freeze({
  jsonLd: 'script[type="application/ld+json"]',
  kolybude: Object.freeze({
    heading: 'h2',
    subHeading: 'h3',
    list: 'ul',
    link: 'a[href*="cherha-"]',
  }),
});

const TIME_RANGE_RE = /(\d{1,2}:\d{2})\s*[–—-]\s*(\d{1,2}:\d{2})/g;
const NO_OUTAGES_RE =
  /відключень(?:\s+за\s+графіком)?\s+немає|відключень\s+не\s+передбачено|без\s+відключень/i;
const NOT_PUBLISHED_RE =
  /ще\s+не\s+опублік[а-яіїєґ]*|немає\s+даних|аварійн[а-яіїєґ]*\s+відключен|екстрен[а-яіїєґ]*\s+відключен|графік[а-яіїєґ]*\s+(?:тимчасово\s+)?не\s+діють|графік[а-яіїєґ]*\s+скасован/i;
const KOLYBUDE_UPDATED_RE = /Оновлено\s+([^<|—\n]{3,60})/i;
const KOLYBUDE_QUEUE_RE = /^Черга\s+(\d+(?:\.\d+)?)$/i;

/** @type {Readonly<Record<string, import('./slots.js').SlotValue>>} */
const SLOT_VALUE_MAP = Object.freeze({
  yes: 'yes',
  no: 'no',
  first: 'first',
  second: 'second',
  // "maybe" marks optional yellow zones (not guaranteed outages, e.g. 10h/day in Mykolaiv);
  // "mfirst"/"msecond" are 30-min switching borders next to guaranteed outages.
  maybe: 'yes',
  mfirst: 'first',
  msecond: 'second',
});

/** @type {readonly import('./slots.js').SlotValue[]} */
const SVITLOBOT_SLOTS = Object.freeze(['yes', 'no', 'first', 'second']);

const HOURS = Array.from({ length: 24 }, (_, i) => String(i + 1));

const pad2 = (n) => String(n).padStart(2, '0');
const isoDateKey = ({ year, month, day }) => `${year}-${pad2(month)}-${pad2(day)}`;

/**
 * @typedef {import('./slots.js').Interval} Interval
 * @typedef {import('./slots.js').SlotValue} SlotValue
 * @typedef {import('./time.js').DateParts} DateParts
 * @typedef {import('./config.js').Region} Region
 * @typedef {Record<string, Record<string, SlotValue>>} DayData
 *
 * @typedef {object} ParsedHtmlSchedule
 * @property {'published' | 'not-published'} status
 * @property {string | null} updatedAt
 * @property {Record<string, Interval[]>} todayQueues
 * @property {Record<string, Interval[]> | null} tomorrowQueues
 */

/**
 * Normalize a raw queue identifier into "N.M" form.
 * Maps plain 1..12 numbers (Chernivtsi "1".."12" / "GPV1".."GPV12") to "1.1".."6.2".
 *
 * @param {string} raw
 * @returns {string | null}
 */
export function normalizeQueueId(raw) {
  const trimmed = raw.trim();
  if (/^\d+\.\d+$/.test(trimmed)) return trimmed;
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (n >= 1 && n <= 12) {
      return `${Math.floor((n - 1) / 2) + 1}.${((n - 1) % 2) + 1}`;
    }
  }
  return null;
}

/**
 * Parse a text description of power-OFF intervals (or a "no outages" notice)
 * into a full-day contiguous list of ON/OFF intervals.
 *
 * @param {string} text
 * @param {string} context
 * @returns {Interval[]}
 */
function parseOffDescription(text, context) {
  const clean = text.replace(/^:\s*/, '').trim();
  if (NO_OUTAGES_RE.test(clean)) return offRangesToIntervals([]);

  const ranges = [];
  for (const m of clean.matchAll(TIME_RANGE_RE)) {
    ranges.push({ start: parseClock(m[1]), end: parseClock(m[2]) });
  }
  if (ranges.length === 0) {
    throw new LayoutChangedError(`${context}: unparsable schedule text "${clean}"`);
  }
  return offRangesToIntervals(ranges);
}

/**
 * Extract WebPage.dateModified ISO string from JSON-LD script blocks.
 *
 * @param {import('cheerio').CheerioAPI} $
 * @returns {string | null}
 */
function readJsonLdDateModified($) {
  let found = null;
  $(SELECTORS.jsonLd).each((_, el) => {
    if (found) return;
    try {
      const parsed = JSON.parse($(el).text());
      const nodes = Array.isArray(parsed['@graph']) ? parsed['@graph'] : [parsed];
      const page = nodes.find((n) => n && n['@type'] === 'WebPage' && n.dateModified);
      if (page) found = parseIsoDateTime(page.dateModified);
    } catch {
      // Ignore unrelated malformed JSON-LD blocks
    }
  });
  return found;
}

/**
 * Parse update timestamp from kolybude.com page.
 * Prefers JSON-LD `WebPage.dateModified`, with fallback to all visible text formats:
 * - "Оновлено 09.10.2026 18:52"
 * - "Оновлено 18 грудня о 17:03"
 * - "оновлено 20.12 20:47"
 * - "оновлено 19:47"
 */
function readKolybudeUpdatedAt($, todayDate, now) {
  const fromJsonLd = readJsonLdDateModified($);
  if (fromJsonLd) return fromJsonLd;

  const bodyText = $('body').text();
  const m = KOLYBUDE_UPDATED_RE.exec(bodyText);
  if (!m) return null;
  const snippet = m[1].trim();
  return (
    parseSiteDateTime(snippet) ??
    parseUkrainianDayTime(snippet, todayDate) ??
    parseShortDateTime(snippet, todayDate) ??
    parseTimeOnDate(snippet, todayDate, now)
  );
}

/**
 * Parse one day section (following an <h2>) on kolybude.com.
 * Reads only the primary operator's `<ul>` (skips secondary operators like ЦЕК or Атомсервіс).
 */
function parseKolybudeSection($, $h2, sectionName) {
  /** @type {Record<string, Interval[]>} */
  const queues = {};
  const paragraphs = [];
  let notPublishedItems = 0;
  let subHeadingsSeen = 0;
  let listParsed = false;

  let curr = $h2.next();
  while (curr.length > 0 && !curr.is(SELECTORS.kolybude.heading)) {
    if (curr.is(SELECTORS.kolybude.subHeading)) {
      subHeadingsSeen += 1;
      if (subHeadingsSeen > 1 || listParsed) break;
    } else if (curr.is(SELECTORS.kolybude.list) && !listParsed) {
      curr.find('> li').each((_, li) => {
        const $li = $(li);
        const $link = $li.find(SELECTORS.kolybude.link).first();
        if ($link.length === 0) return;

        const label = $link.text().trim();
        const m = KOLYBUDE_QUEUE_RE.exec(label);
        if (!m) return; // Ignore non-standard sub-operators like "Черга 1.1 Пд"

        const id = normalizeQueueId(m[1]);
        if (!id) {
          throw new LayoutChangedError(`kolybude.com ${sectionName}: unrecognised queue "${label}"`);
        }
        if (queues[id]) {
          throw new LayoutChangedError(`kolybude.com ${sectionName}: duplicate queue ${id}`);
        }

        const fullText = $li.text().trim();
        const desc = fullText.startsWith(label) ? fullText.slice(label.length) : fullText;
        if (NOT_PUBLISHED_RE.test(desc)) {
          notPublishedItems += 1;
          return;
        }
        queues[id] = parseOffDescription(desc, `kolybude.com ${sectionName} (${label})`);
      });
      listParsed = true;
    } else if (curr.is('p')) {
      paragraphs.push(curr.text().trim());
    }
    curr = curr.next();
  }

  return { queues, count: Object.keys(queues).length, notPublishedItems, paragraphs };
}

/**
 * Parse a kolybude.com region page (SSR HTML, today + optional tomorrow).
 * Pure function: no I/O, no clock.
 *
 * Handles midnight cache lag cleanly: if the today heading still shows yesterday's
 * date right after 00:00 Kyiv, reads the tomorrow heading if it matches `todayDate`,
 * or reports `not-published` so the run skips without failing. Pages older than
 * yesterday still raise `LayoutChangedError`.
 *
 * @param {string} html
 * @param {DateParts} todayDate  Expected Kyiv calendar date for today
 * @param {Date} [now]           Current instant for time-only fallback rollover
 * @returns {ParsedHtmlSchedule}
 */
export function parseKolybudePage(html, todayDate, now) {
  const $ = cheerio.load(html);

  const headings = $(SELECTORS.kolybude.heading).toArray();
  const todayH2 = headings.find((el) => /графік.*на\s+сьогодні/i.test($(el).text()));
  if (!todayH2) {
    throw new LayoutChangedError('kolybude.com: missing today schedule heading');
  }

  const updatedAt = readKolybudeUpdatedAt($, todayDate, now);
  const tomorrowH2 = headings.find((el) => /графік.*на\s+завтра/i.test($(el).text()));

  // Guard against stale cached pages while gracefully handling midnight rollover.
  const headingDate = parseUkrainianDateOnly($(todayH2).text());
  if (headingDate && !sameDate(headingDate, todayDate)) {
    if (sameDate(headingDate, addDays(todayDate, -1))) {
      if (tomorrowH2) {
        const tomDate = parseUkrainianDateOnly($(tomorrowH2).text());
        if (!tomDate || sameDate(tomDate, todayDate)) {
          const rolledToday = parseKolybudeSection($, $(tomorrowH2), 'today (rolled from tomorrow)');
          if (rolledToday.count > 0) {
            return {
              status: 'published',
              updatedAt,
              todayQueues: rolledToday.queues,
              tomorrowQueues: null,
            };
          }
        }
      }
      return { status: 'not-published', updatedAt, todayQueues: {}, tomorrowQueues: null };
    }
    throw new LayoutChangedError(`kolybude.com: today heading date mismatch ("${$(todayH2).text().trim()}")`);
  }

  const todaySection = parseKolybudeSection($, $(todayH2), 'today');
  if (todaySection.count === 0) {
    if (todaySection.notPublishedItems > 0 || todaySection.paragraphs.some((p) => NOT_PUBLISHED_RE.test(p))) {
      return { status: 'not-published', updatedAt, todayQueues: {}, tomorrowQueues: null };
    }
    throw new LayoutChangedError('kolybude.com: no schedule items found for today');
  }

  let tomorrowQueues = null;
  if (tomorrowH2) {
    const tomDate = parseUkrainianDateOnly($(tomorrowH2).text());
    if (!tomDate || sameDate(tomDate, addDays(todayDate, 1))) {
      const tomorrowSection = parseKolybudeSection($, $(tomorrowH2), 'tomorrow');
      if (tomorrowSection.count > 0) {
        tomorrowQueues = tomorrowSection.queues;
      }
    }
  }

  return {
    status: 'published',
    updatedAt,
    todayQueues: todaySection.queues,
    tomorrowQueues,
  };
}

/**
 * Validate and normalize a single day's GPV map from a fact-json feed.
 * Accepts canonical `GPV1.1` keys as well as Chernivtsi `GPV1..GPV12` and `1..12`.
 *
 * @param {unknown} rawDay
 * @param {Region} region
 * @param {string} label
 * @returns {DayData}
 */
function normalizeFactDay(rawDay, region, label) {
  if (!rawDay || typeof rawDay !== 'object' || Array.isArray(rawDay)) {
    throw new DataValidationError(`${region.key} (${label}): invalid day data object`);
  }

  /** @type {Record<string, unknown>} */
  const dayObj = {};
  for (const [rawKey, val] of Object.entries(rawDay)) {
    const stripped = rawKey.replace(/^GPV/i, '');
    const id = normalizeQueueId(stripped);
    if (!id) continue;
    const canonical = `GPV${id}`;
    // Prefer explicit N.M keys if both forms were ever present
    if (!Object.hasOwn(dayObj, canonical) || stripped.includes('.')) {
      dayObj[canonical] = val;
    }
  }

  const missing = region.queues.filter((id) => !Object.hasOwn(dayObj, `GPV${id}`));
  if (missing.length > 0) {
    throw new DataValidationError(
      `${region.key} (${label}): missing queue(s) ${missing.join(', ')} (got ${Object.keys(dayObj).length}/${region.queues.length})`,
    );
  }

  /** @type {DayData} */
  const out = {};
  for (const id of region.queues) {
    const key = `GPV${id}`;
    const rawHours = dayObj[key];
    if (!rawHours || typeof rawHours !== 'object' || Array.isArray(rawHours)) {
      throw new DataValidationError(`${region.key} (${label}) ${key}: invalid hours object`);
    }
    /** @type {Record<string, SlotValue>} */
    const hours = {};
    for (const h of HOURS) {
      const val = /** @type {Record<string, unknown>} */ (rawHours)[h];
      const mapped = typeof val === 'string' ? SLOT_VALUE_MAP[val] : undefined;
      if (!mapped) {
        throw new DataValidationError(
          `${region.key} (${label}) ${key} hour ${h}: unexpected slot value "${String(val)}"`,
        );
      }
      hours[h] = mapped;
    }
    out[key] = hours;
  }
  return out;
}

/**
 * Parse a `fact.data` JSON feed (uapowerguardkit/outage-data-ua,
 * yaroslav2901/OE_OUTAGE_DATA, oldevnet/eos_ua, vn-progr/gpv-voe-vinnytsia).
 *
 * Normalizes UTC-midnight day keys to Kyiv-midnight keys, maps Chernivtsi
 * `GPV1..12`/`1..12` keys to `GPV1.1..GPV6.2`, and maps `maybe`/`mfirst`/`msecond`
 * strictly onto `yes`/`no`/`first`/`second`.
 *
 * @param {unknown} json
 * @param {Region} region
 * @param {DateParts} todayDate
 * @param {Date} now
 * @param {{ warn?: (msg: string) => void }} [logger]
 * @returns {{ updatedAt: string, days: Record<string, DayData>, tomorrow: boolean }}
 */
export function parseFactJson(json, region, todayDate, now, logger) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new DataValidationError(`${region.key}: expected JSON object`);
  }
  const doc = /** @type {Record<string, any>} */ (json);
  const rawData = doc.fact?.data;
  if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
    throw new DataValidationError(`${region.key}: missing fact.data`);
  }

  // Re-index days by Kyiv calendar date to handle feeds that emit UTC midnight timestamps.
  /** @type {Map<number, unknown>} */
  const byKyivMidnight = new Map();
  for (const [tsKey, dayValue] of Object.entries(rawData)) {
    const secs = Number(tsKey);
    if (!Number.isFinite(secs) || secs <= 0) continue;
    const date = toKyivDate(new Date(secs * 1000));
    byKyivMidnight.set(kyivMidnightTimestamp(date), dayValue);
  }

  const todayTs = kyivMidnightTimestamp(todayDate);
  if (!byKyivMidnight.has(todayTs)) {
    throw new DataValidationError(`${region.key}: feed has no schedule for today`);
  }

  const todayData = normalizeFactDay(byKyivMidnight.get(todayTs), region, 'today');
  /** @type {Record<string, DayData>} */
  const days = { [todayTs]: todayData };

  let tomorrow = false;
  const tomorrowTs = kyivMidnightTimestamp(addDays(todayDate, 1));
  if (byKyivMidnight.has(tomorrowTs)) {
    try {
      days[tomorrowTs] = normalizeFactDay(byKyivMidnight.get(tomorrowTs), region, 'tomorrow');
      tomorrow = true;
    } catch (err) {
      logger?.warn?.(`${region.key}: tomorrow skipped from JSON feed: ${err.message}`);
    }
  }

  // Prefer the source's fact.update unless it is missing or erroneously in the future.
  const maxAllowedMs = now.getTime() + 60 * 60 * 1000;
  const fromFactUpdate = parseSiteDateTime(doc.fact?.update ?? doc.fact?.updateFact ?? '');
  const updatedAt =
    fromFactUpdate && Date.parse(fromFactUpdate) <= maxAllowedMs
      ? fromFactUpdate
      : parseIsoDateTime(doc.lastUpdated);

  if (!updatedAt) {
    throw new DataValidationError(`${region.key}: JSON feed has no valid update timestamp`);
  }

  return { updatedAt, days, tomorrow };
}

/**
 * Convert a 24-element Svitlobot slot array (`0|1|2|3`) into our hourly map (`"1".."24"`).
 */
function parseSvitlobotSlots(slots, context) {
  if (!Array.isArray(slots) || slots.length !== 24) {
    throw new DataValidationError(`${context}: expected 24 hourly slots`);
  }
  /** @type {Record<string, SlotValue>} */
  const out = {};
  for (let i = 0; i < 24; i++) {
    const mapped = Number.isInteger(slots[i]) ? SVITLOBOT_SLOTS[slots[i]] : undefined;
    if (!mapped) {
      throw new DataValidationError(`${context} hour ${i + 1}: invalid Svitlobot slot "${String(slots[i])}"`);
    }
    out[String(i + 1)] = mapped;
  }
  return out;
}

/**
 * Parse a collection of `Svitlobot-official/timetables` per-queue JSON documents
 * for one region (CC BY 4.0 — https://svitlobot.in.ua).
 *
 * @param {Record<string, unknown>} queueDocs  Map of queue id (e.g. "1.1") -> parsed JSON
 * @param {Region} region
 * @param {DateParts} todayDate
 * @returns {
 *   | { status: 'published', updatedAt: string, days: Record<string, DayData>, tomorrow: boolean }
 *   | { status: 'not-published', updatedAt: null, days: Record<string, DayData>, tomorrow: false }
 * }
 */
export function parseSvitlobotQueues(queueDocs, region, todayDate) {
  const todayKey = isoDateKey(todayDate);
  const tomorrowKey = isoDateKey(addDays(todayDate, 1));
  const todayTs = kyivMidnightTimestamp(todayDate);
  const tomorrowTs = kyivMidnightTimestamp(addDays(todayDate, 1));

  /** @type {DayData} */
  const todayData = {};
  /** @type {DayData} */
  const tomorrowData = {};
  let allHaveTomorrow = true;
  let latestUpdatedMs = -Infinity;

  for (const id of region.queues) {
    const raw = queueDocs[id];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DataValidationError(`${region.key}: Svitlobot missing document for queue ${id}`);
    }
    const doc = /** @type {Record<string, any>} */ (raw);
    if (!Array.isArray(doc.days)) {
      throw new DataValidationError(`${region.key}: Svitlobot queue ${id} missing days array`);
    }

    const iso = parseIsoDateTime(doc.source_updated_at) ?? parseIsoDateTime(doc.updated_at);
    if (iso) {
      const ms = Date.parse(iso);
      if (ms > latestUpdatedMs) latestUpdatedMs = ms;
    }

    const todayEntry = doc.days.find((d) => d && d.date === todayKey);
    if (!todayEntry) {
      throw new DataValidationError(`${region.key}: Svitlobot queue ${id} missing entry for ${todayKey}`);
    }
    if (todayEntry.slots === null) {
      return { status: 'not-published', updatedAt: null, days: {}, tomorrow: false };
    }
    if (!Array.isArray(todayEntry.slots)) {
      throw new DataValidationError(`${region.key}: Svitlobot queue ${id} has invalid slots for ${todayKey}`);
    }
    todayData[`GPV${id}`] = parseSvitlobotSlots(todayEntry.slots, `${region.key} Svitlobot ${id} today`);

    if (allHaveTomorrow) {
      const tomEntry = doc.days.find((d) => d && d.date === tomorrowKey);
      if (tomEntry && Array.isArray(tomEntry.slots)) {
        try {
          tomorrowData[`GPV${id}`] = parseSvitlobotSlots(
            tomEntry.slots,
            `${region.key} Svitlobot ${id} tomorrow`,
          );
        } catch {
          allHaveTomorrow = false;
        }
      } else {
        allHaveTomorrow = false;
      }
    }
  }

  if (!Number.isFinite(latestUpdatedMs)) {
    throw new DataValidationError(`${region.key}: Svitlobot documents have no valid update timestamp`);
  }

  /** @type {Record<string, DayData>} */
  const days = { [todayTs]: todayData };
  if (allHaveTomorrow) days[tomorrowTs] = tomorrowData;

  return {
    status: 'published',
    updatedAt: new Date(latestUpdatedMs).toISOString(),
    days,
    tomorrow: allHaveTomorrow,
  };
}
