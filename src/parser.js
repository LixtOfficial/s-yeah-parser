import * as cheerio from 'cheerio';
import { DataValidationError, LayoutChangedError } from './errors.js';
import { offRangesToIntervals, parseClock } from './slots.js';
import {
  addDays,
  clipIntervalToKyivDay,
  kyivMidnightTimestamp,
  parseDateOnly,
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
  energyKs: Object.freeze({
    todayHeading: '#sogodni',
    tomorrowHeading: '#zavtra',
    list: 'ul.sched-list',
  }),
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
  /ще\s+не\s+опублікован|ще\s+не\s+опублікував|немає\s+даних|аварійн[а-яіїєґ]*\s+відключен|екстрен[а-яіїєґ]*\s+відключен|графік[а-яіїєґ]*\s+(?:тимчасово\s+)?не\s+діють|графік[а-яіїєґ]*\s+скасован/i;
const KOLYBUDE_UPDATED_RE = /Оновлено\s+([^<|—\n]{3,60})/i;
const KOLYBUDE_QUEUE_RE = /^Черга\s+(\d+(?:\.\d+)?)$/i;
const EXTRA_OPERATOR_RE = /^(?:УЗ|ЦЕК)\b/i;

/** @type {Readonly<Record<string, import('./slots.js').SlotValue>>} */
const SLOT_VALUE_MAP = Object.freeze({
  yes: 'yes',
  no: 'no',
  first: 'first',
  second: 'second',
  maybe: 'no',
  mfirst: 'first',
  msecond: 'second',
});

const HOURS = Array.from({ length: 24 }, (_, i) => String(i + 1));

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
 * Maps plain 1..12 numbers (Chernivtsi "Група 1".."Група 12") to "1.1".."6.2".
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
 * Works for both energy.ks.ua and kolybude.com.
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
 * Parse one day section (#sogodni or #zavtra) of an energy.ks.ua page.
 * Reads only the primary operator's `ul.sched-list` before any `h2`/`h3`
 * (ignoring `<details>` Ukrzaliznytsia lists and `<h3>Групи ЦЕК</h3>`).
 */
function parseEnergyKsSection($, h2El, sectionName) {
  /** @type {Record<string, Interval[]>} */
  const queues = {};
  const listItems = [];
  const paragraphs = [];

  let curr = h2El.next();
  while (curr.length > 0 && !curr.is('h2, h3')) {
    if (curr.is(SELECTORS.energyKs.list)) {
      curr.find('> li').each((_, li) => listItems.push($(li)));
    } else if (curr.is('p')) {
      paragraphs.push(curr.text().trim());
    }
    curr = curr.next();
  }

  for (const $li of listItems) {
    const labelText = $li.find('b').first().text().trim();
    if (!labelText) {
      throw new LayoutChangedError(`energy.ks.ua ${sectionName}: list item missing <b> queue label`);
    }

    const rawParts = labelText
      .replace(/^Груп[аи]\s+/i, '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (rawParts.length > 0 && rawParts.every((p) => EXTRA_OPERATOR_RE.test(p))) {
      continue;
    }

    const ids = rawParts.map(normalizeQueueId);
    if (ids.length === 0 || ids.some((id) => !id)) {
      throw new LayoutChangedError(`energy.ks.ua ${sectionName}: unrecognised queue label "${labelText}"`);
    }

    const fullText = $li.text().trim();
    const desc = fullText.startsWith(labelText) ? fullText.slice(labelText.length) : fullText;
    const intervals = parseOffDescription(desc, `energy.ks.ua ${sectionName} (${labelText})`);

    for (const id of ids) {
      if (queues[id]) {
        throw new LayoutChangedError(`energy.ks.ua ${sectionName}: duplicate queue ${id}`);
      }
      queues[id] = intervals;
    }
  }

  return { queues, count: Object.keys(queues).length, paragraphs };
}

/**
 * Parse an energy.ks.ua region page (contains both today and tomorrow).
 * Pure function: no I/O, no clock.
 *
 * Handles midnight cache lag cleanly: if `#sogodni` still shows yesterday's date
 * right after 00:00 Kyiv while `#zavtra` already matches `todayDate`, reads
 * `#zavtra` as today's schedule (or reports `not-published` if not yet published).
 *
 * @param {string} html
 * @param {DateParts} todayDate  Expected Kyiv calendar date for today
 * @returns {ParsedHtmlSchedule}
 */
export function parseEnergyKsPage(html, todayDate) {
  const $ = cheerio.load(html);
  const $today = $(SELECTORS.energyKs.todayHeading).first();
  if ($today.length === 0) {
    throw new LayoutChangedError('energy.ks.ua: missing #sogodni heading');
  }

  const updatedAt = readJsonLdDateModified($);
  const todayHeadingDate = parseDateOnly($today.text());
  if (!todayHeadingDate) {
    throw new LayoutChangedError(`energy.ks.ua: unparsable #sogodni date ("${$today.text().trim()}")`);
  }

  const $tomorrow = $(SELECTORS.energyKs.tomorrowHeading).first();

  // Midnight rollover grace: static page hasn't regenerated since 00:00 Kyiv yet,
  // so #sogodni is yesterday and #zavtra is actually today.
  if (sameDate(todayHeadingDate, addDays(todayDate, -1))) {
    if ($tomorrow.length > 0) {
      const tomorrowHeadingDate = parseDateOnly($tomorrow.text());
      if (tomorrowHeadingDate && sameDate(tomorrowHeadingDate, todayDate)) {
        const rolledToday = parseEnergyKsSection($, $tomorrow, 'today (rolled from #zavtra)');
        if (rolledToday.count > 0) {
          return {
            status: 'published',
            updatedAt,
            todayQueues: rolledToday.queues,
            tomorrowQueues: null,
          };
        }
        return { status: 'not-published', updatedAt, todayQueues: {}, tomorrowQueues: null };
      }
    }
    throw new LayoutChangedError(`energy.ks.ua: #sogodni date mismatch ("${$today.text().trim()}")`);
  }

  if (!sameDate(todayHeadingDate, todayDate)) {
    throw new LayoutChangedError(`energy.ks.ua: #sogodni date mismatch ("${$today.text().trim()}")`);
  }

  const todaySection = parseEnergyKsSection($, $today, 'today');

  if (todaySection.count === 0) {
    if (todaySection.paragraphs.some((p) => NOT_PUBLISHED_RE.test(p))) {
      return { status: 'not-published', updatedAt, todayQueues: {}, tomorrowQueues: null };
    }
    throw new LayoutChangedError('energy.ks.ua: no schedule items and no "not published" notice in #sogodni');
  }

  let tomorrowQueues = null;
  if ($tomorrow.length > 0) {
    const tomorrowHeadingDate = parseDateOnly($tomorrow.text());
    if (tomorrowHeadingDate && sameDate(tomorrowHeadingDate, addDays(todayDate, 1))) {
      const tomorrowSection = parseEnergyKsSection($, $tomorrow, 'tomorrow');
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
        queues[id] = parseOffDescription(desc, `kolybude.com ${sectionName} (${label})`);
      });
      listParsed = true;
    } else if (curr.is('p')) {
      paragraphs.push(curr.text().trim());
    }
    curr = curr.next();
  }

  return { queues, count: Object.keys(queues).length, paragraphs };
}

/**
 * Parse a kolybude.com region page (SSR HTML, today + optional tomorrow).
 * Pure function: no I/O, no clock.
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

  // If the heading carries an explicit calendar date, guard against stale cached pages
  // and handle midnight rollover (yesterday in todayH2, today in tomorrowH2).
  const headingDate = parseUkrainianDateOnly($(todayH2).text());
  if (headingDate && !sameDate(headingDate, todayDate)) {
    if (sameDate(headingDate, addDays(todayDate, -1)) && tomorrowH2) {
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
        return { status: 'not-published', updatedAt, todayQueues: {}, tomorrowQueues: null };
      }
    }
    throw new LayoutChangedError(`kolybude.com: today heading date mismatch ("${$(todayH2).text().trim()}")`);
  }

  const todaySection = parseKolybudeSection($, $(todayH2), 'today');
  if (todaySection.count === 0) {
    if (todaySection.paragraphs.some((p) => NOT_PUBLISHED_RE.test(p))) {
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
 * @param {unknown} rawDay
 * @param {Region} region
 * @param {string} label
 * @returns {DayData}
 */
function normalizeFactDay(rawDay, region, label) {
  if (!rawDay || typeof rawDay !== 'object' || Array.isArray(rawDay)) {
    throw new DataValidationError(`${region.key} (${label}): invalid day data object`);
  }
  const dayObj = /** @type {Record<string, unknown>} */ (rawDay);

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
 * yaroslav2901/OE_OUTAGE_DATA, vn-progr/gpv-voe-vinnytsia).
 *
 * Normalizes UTC-midnight day keys to Kyiv-midnight keys and maps `maybe`/`mfirst`/`msecond`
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
 * Parse a `mrkaktuz/outages-data` JSON document (e.g. mykolaiv.json, dtek-*.json).
 * Clips intervals across Kyiv midnight boundaries so cross-midnight outages are preserved.
 *
 * @param {unknown} json
 * @param {Region} region
 * @param {DateParts} todayDate
 * @returns {{ updatedAt: string, todayQueues: Record<string, Interval[]>, tomorrowQueues: Record<string, Interval[]> | null }}
 */
export function parseMrkaktuzJson(json, region, todayDate) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new DataValidationError(`${region.key}: expected mrkaktuz JSON object`);
  }
  const doc = /** @type {Record<string, any>} */ (json);
  if (doc.status?.ok !== true) {
    throw new DataValidationError(`${region.key}: mrkaktuz status not ok (${doc.status?.code ?? 'unknown'})`);
  }
  if (!doc.schedules || typeof doc.schedules !== 'object') {
    throw new DataValidationError(`${region.key}: mrkaktuz JSON missing schedules`);
  }

  const updatedAt = parseIsoDateTime(doc.updatedAt) ?? parseSiteDateTime(doc.status?.sourceUpdatedAt ?? '');
  if (!updatedAt) {
    throw new DataValidationError(`${region.key}: mrkaktuz JSON missing valid updatedAt`);
  }

  const tomorrowDate = addDays(todayDate, 1);

  const extractForDate = (date) => {
    /** @type {Record<string, Interval[]>} */
    const queues = {};
    let totalOffRanges = 0;

    for (const id of region.queues) {
      const entry = doc.schedules[id];
      if (!entry || !Array.isArray(entry.intervals)) {
        throw new DataValidationError(`${region.key}: mrkaktuz JSON missing schedule for queue ${id}`);
      }
      const offRanges = [];
      for (const iv of entry.intervals) {
        if (iv.kind !== 'off' && iv.kind !== 'possible') continue;
        const clipped = clipIntervalToKyivDay(iv.start, iv.end, date);
        if (clipped) offRanges.push(clipped);
      }
      totalOffRanges += offRanges.length;
      queues[id] = offRangesToIntervals(offRanges);
    }
    return { queues, totalOffRanges };
  };

  const today = extractForDate(todayDate);
  const updatedOnToday = sameDate(toKyivDate(new Date(updatedAt)), todayDate);
  if (today.totalOffRanges === 0 && !updatedOnToday) {
    throw new DataValidationError(`${region.key}: mrkaktuz data appears stale (${updatedAt})`);
  }

  const tomorrow = extractForDate(tomorrowDate);
  return {
    updatedAt,
    todayQueues: today.queues,
    tomorrowQueues: tomorrow.totalOffRanges > 0 ? tomorrow.queues : null,
  };
}
