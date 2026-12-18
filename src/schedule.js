import { DataValidationError } from './errors.js';
import { fetchHtml, fetchJson } from './http.js';
import { parseEnergyKsPage, parseFactJson, parseKolybudePage, parseMrkaktuzJson } from './parser.js';
import { toHourlySlots } from './slots.js';
import { addDays, formatSiteDateTime, kyivMidnightTimestamp, sameDate, toKyivDate } from './time.js';

const pad2 = (n) => String(n).padStart(2, '0');
/** Minutes from midnight -> "HH:MM" */
const fmt = (minutes) => `${pad2(Math.floor(minutes / 60))}:${pad2(minutes % 60)}`;

/**
 * @typedef {import('./config.js').Region} Region
 * @typedef {import('./config.js').RegionSource} RegionSource
 * @typedef {import('./slots.js').Interval} Interval
 * @typedef {import('./slots.js').SlotValue} SlotValue
 * @typedef {Record<string, Record<string, SlotValue>>} DayData  GPV<queue> -> hour -> value
 *
 * @typedef {object} RegionResult
 * @property {string} regionId
 * @property {string} lastUpdated
 * @property {{ data: Record<string, DayData>, update: string, today: number }} fact
 */

/**
 * Convert parsed queues to the output shape and verify them against the
 * region's expected queues. Missing queues are an ERROR (never silently
 * assumed to have power); unexpected extra queues are reported as warnings.
 *
 * @param {Record<string, Interval[]>} queues
 * @param {Region} region
 * @param {{ warn?: (msg: string) => void }} [logger]
 * @returns {DayData}
 */
export function buildDayData(queues, region, logger) {
  const missing = region.queues.filter((id) => !queues[id]);
  if (missing.length > 0) {
    throw new DataValidationError(
      `${region.key}: missing queue(s) ${missing.join(', ')} (got ${Object.keys(queues).length}/${region.queues.length})`,
    );
  }

  const extra = Object.keys(queues).filter((id) => !region.queues.includes(id));
  if (extra.length > 0) logger?.warn?.(`${region.key}: ignoring unexpected queue(s) ${extra.join(', ')}`);

  /** @type {DayData} */
  const data = {};
  for (const id of region.queues) {
    try {
      data[`GPV${id}`] = toHourlySlots(queues[id], {
        onRound: (from, to) =>
          logger?.warn?.(
            `${region.key} queue ${id}: ${fmt(from)} rounded to ${fmt(to)} (30-min granularity)`,
          ),
      });
    } catch (err) {
      throw new DataValidationError(`${region.key} queue ${id}: ${err.message}`, { cause: err });
    }
  }
  return data;
}

/**
 * Build a validated RegionResult from parsed today (+ optional tomorrow) intervals.
 */
function assembleFromIntervals(region, startDate, updatedAt, todayQueues, tomorrowQueues, logger) {
  if (!updatedAt) throw new DataValidationError(`${region.key}: page has no readable update time`);

  const todayTs = kyivMidnightTimestamp(startDate);
  /** @type {Record<string, DayData>} */
  const days = { [todayTs]: buildDayData(todayQueues, region, logger) };

  let tomorrow = false;
  if (tomorrowQueues) {
    try {
      days[kyivMidnightTimestamp(addDays(startDate, 1))] = buildDayData(tomorrowQueues, region, logger);
      tomorrow = true;
    } catch (err) {
      logger?.warn?.(`${region.key}: tomorrow's schedule skipped: ${err.message}`);
    }
  }

  return {
    tomorrow,
    result: {
      regionId: region.path,
      lastUpdated: updatedAt,
      fact: {
        data: days,
        update: formatSiteDateTime(updatedAt),
        today: todayTs,
      },
    },
  };
}

/**
 * Fetch and parse a single configured source for a region.
 * @param {Region} region
 * @param {RegionSource} source
 * @param {object} ctx
 */
async function fetchFromSource(region, source, { startDate, now, fetchPage, fetchJsonDoc, logger }) {
  if (source.type === 'fact-json') {
    const json = await fetchJsonDoc(source.url, { logger });
    const parsed = parseFactJson(json, region, startDate, now(), logger);
    return {
      status: 'ok',
      source: source.label,
      tomorrow: parsed.tomorrow,
      result: {
        regionId: region.path,
        lastUpdated: parsed.updatedAt,
        fact: {
          data: parsed.days,
          update: formatSiteDateTime(parsed.updatedAt),
          today: kyivMidnightTimestamp(startDate),
        },
      },
    };
  }

  if (source.type === 'mrkaktuz') {
    const json = await fetchJsonDoc(source.url, { logger });
    const parsed = parseMrkaktuzJson(json, region, startDate);
    const assembled = assembleFromIntervals(
      region,
      startDate,
      parsed.updatedAt,
      parsed.todayQueues,
      parsed.tomorrowQueues,
      logger,
    );
    return { status: 'ok', source: source.label, ...assembled };
  }

  const html = await fetchPage(source.url, { logger });
  const parsed =
    source.type === 'energy-ks' ? parseEnergyKsPage(html, startDate) : parseKolybudePage(html, startDate);

  if (parsed.status === 'not-published') return { status: 'not-published', source: source.label };

  const assembled = assembleFromIntervals(
    region,
    startDate,
    parsed.updatedAt,
    parsed.todayQueues,
    parsed.tomorrowQueues,
    logger,
  );
  return { status: 'ok', source: source.label, ...assembled };
}

/**
 * Download and assemble the schedule for one region, trying configured sources
 * in priority order and falling back on failure.
 *
 * @param {Region} region
 * @param {object} [deps]
 * @param {typeof fetchHtml} [deps.fetchPage]
 * @param {typeof fetchJson} [deps.fetchJsonDoc]
 * @param {(source: RegionSource) => Promise<void>} [deps.beforeSource]
 * @param {() => Date} [deps.now]
 * @param {{ info?: Function, warn?: Function }} [deps.logger]
 * @returns {Promise<
 *   | { status: 'ok', source: string, result: RegionResult, tomorrow: boolean }
 *   | { status: 'not-published' }
 *   | { status: 'unavailable' }
 * >}
 */
export async function fetchRegion(region, deps = {}) {
  const {
    fetchPage = fetchHtml,
    fetchJsonDoc = fetchJson,
    beforeSource,
    now = () => new Date(),
    logger,
  } = deps;

  if (!region.sources || region.sources.length === 0) {
    return { status: 'unavailable' };
  }

  const startDate = toKyivDate(now());
  let sawNotPublished = false;
  let lastError = null;

  for (const [index, source] of region.sources.entries()) {
    try {
      await beforeSource?.(source);
      const outcome = await fetchFromSource(region, source, {
        startDate,
        now,
        fetchPage,
        fetchJsonDoc,
        logger,
      });

      if (outcome.status === 'not-published') {
        sawNotPublished = true;
        if (index < region.sources.length - 1) {
          logger?.warn?.(`${region.key} [${source.label}]: not published yet, trying fallback`);
        }
        continue;
      }

      // If midnight passed while we were fetching, "today" is no longer what we labelled it.
      if (!sameDate(startDate, toKyivDate(now()))) {
        throw new DataValidationError(`${region.key}: date changed while fetching, will retry on next run`);
      }

      return outcome;
    } catch (err) {
      lastError = err;
      if (index < region.sources.length - 1) {
        logger?.warn?.(`${region.key} [${source.label}] failed (${err.message}) — trying fallback`);
      }
    }
  }

  if (sawNotPublished) return { status: 'not-published' };
  throw lastError;
}
