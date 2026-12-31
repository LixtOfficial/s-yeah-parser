import { HTTP } from './config.js';
import { DataValidationError, HttpError, NetworkError } from './errors.js';
import { fetchHtml, fetchJson } from './http.js';
import { parseFactJson, parseKolybudePage, parseSvitlobotQueues } from './parser.js';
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
 * Per-run origin circuit breaker. Trips immediately on HTTP 403 or long HTTP 429
 * rate-limit bans, or after `threshold` consecutive host-level failures (timeouts,
 * network errors, 5xx) so subsequent regions fail over to healthy fallbacks in 0ms.
 *
 * @param {number} [threshold]
 */
export function createOriginCircuitBreaker(threshold = HTTP.circuitBreakerThreshold) {
  /** @type {Map<string, number>} */
  const failures = new Map();
  /** @type {Map<string, string>} */
  const openReason = new Map();

  const originOf = (url) => new URL(url).origin;

  return {
    /** @param {string} url @returns {string | null} reason if tripped, else null */
    getOpenReason(url) {
      return openReason.get(originOf(url)) ?? null;
    },
    /** @param {string} url */
    recordSuccess(url) {
      failures.delete(originOf(url));
    },
    /** @param {string} url @param {Error} err */
    recordFailure(url, err) {
      const origin = originOf(url);
      const isImmediateBlock =
        err instanceof HttpError && (err.status === 403 || (err.status === 429 && !err.retryable));
      const isHostOutage =
        err instanceof NetworkError ||
        (err instanceof HttpError && (err.status >= 500 || err.status === 429));

      if (isImmediateBlock) {
        openReason.set(origin, `blocked/rate-limited (${err.message})`);
        return;
      }
      if (!isHostOutage) return;

      const count = (failures.get(origin) ?? 0) + 1;
      failures.set(origin, count);
      if (count >= threshold) {
        openReason.set(origin, `${count} consecutive host failures (${err.message})`);
      }
    },
  };
}

/**
 * Run async work over `items` with at most `limit` concurrent promises.
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
export async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const count = Math.min(Math.max(1, limit), items.length);

  await Promise.all(
    Array.from({ length: count }, async () => {
      while (next < items.length) {
        const idx = next++;
        results[idx] = await worker(items[idx], idx);
      }
    }),
  );
  return results;
}

/**
 * Map a canonical queue id (e.g. "1.1") to its filename in `Svitlobot-official/timetables`.
 * Chernivtsi uses plain 1..12 filenames (`plainQueueFiles: true`).
 */
export function svitlobotQueueFile(queueId, plainQueueFiles = false) {
  if (!plainQueueFiles) return `${queueId}.json`;
  const [major, minor] = queueId.split('.').map(Number);
  return `${(major - 1) * 2 + minor}.json`;
}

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

  if (source.type === 'svitlobot') {
    /** @type {Record<string, unknown>} */
    const queueDocs = {};
    await mapWithConcurrency(region.queues, HTTP.svitlobotConcurrency, async (id) => {
      const file = svitlobotQueueFile(id, source.plainQueueFiles);
      queueDocs[id] = await fetchJsonDoc(`${source.url}/${file}`, { logger });
    });
    const parsed = parseSvitlobotQueues(queueDocs, region, startDate);
    if (parsed.status === 'not-published') return { status: 'not-published', source: source.label };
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

  const html = await fetchPage(source.url, { logger });
  const parsed = parseKolybudePage(html, startDate, now());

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
 * @param {ReturnType<typeof createOriginCircuitBreaker>} [deps.circuitBreaker]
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
    circuitBreaker,
    now = () => new Date(),
    logger,
  } = deps;

  if (!region.sources || region.sources.length === 0) {
    return { status: 'unavailable' };
  }

  // Retry once if midnight Kyiv passed mid-fetch so boundary runs don't flake.
  for (let dateAttempt = 0; dateAttempt < 2; dateAttempt++) {
    const startDate = toKyivDate(now());
    let sawNotPublished = false;
    let lastError = null;
    let rolledOver = false;

    for (const [index, source] of region.sources.entries()) {
      const openReason = circuitBreaker?.getOpenReason(source.url);
      if (openReason) {
        lastError = new NetworkError(`Skipped ${source.label}: circuit open (${openReason})`);
        if (index < region.sources.length - 1) {
          logger?.warn?.(`${region.key} [${source.label}] skipped (circuit open) — trying fallback`);
        }
        continue;
      }

      try {
        await beforeSource?.(source);
        const outcome = await fetchFromSource(region, source, {
          startDate,
          now,
          fetchPage,
          fetchJsonDoc,
          logger,
        });
        circuitBreaker?.recordSuccess(source.url);

        if (outcome.status === 'not-published') {
          sawNotPublished = true;
          if (index < region.sources.length - 1) {
            logger?.warn?.(`${region.key} [${source.label}]: not published yet, trying fallback`);
          }
          continue;
        }

        if (!sameDate(startDate, toKyivDate(now()))) {
          if (dateAttempt === 0) {
            logger?.warn?.(`${region.key}: Kyiv date rolled over mid-fetch, retrying with new date`);
            rolledOver = true;
            break;
          }
          throw new DataValidationError(`${region.key}: date changed while fetching, will retry on next run`);
        }

        return outcome;
      } catch (err) {
        circuitBreaker?.recordFailure(source.url, err);
        lastError = err;
        if (index < region.sources.length - 1) {
          logger?.warn?.(`${region.key} [${source.label}] failed (${err.message}) — trying fallback`);
        }
      }
    }

    if (rolledOver) continue;
    if (sawNotPublished) return { status: 'not-published' };
    throw lastError;
  }

  throw new DataValidationError(`${region.key}: date changed while fetching, will retry on next run`);
}
