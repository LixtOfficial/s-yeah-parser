import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HTTP, REGIONS } from './config.js';
import { createOriginCircuitBreaker, fetchRegion } from './schedule.js';
import { saveRegion } from './store.js';

const OUTPUT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'output');

const logger = {
  info: (msg) => console.log(msg),
  warn: (msg) => console.warn(`  ⚠ ${msg}`),
  error: (msg) => console.error(`  ✗ ${msg}`),
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Rate-limit requests per origin to stay polite to HTML sites without slowing down CDN JSON fetches. */
function createOriginThrottle() {
  /** @type {Map<string, number>} */
  const lastByOrigin = new Map();

  /** @param {import('./config.js').RegionSource} source */
  return async (source) => {
    const origin = new URL(source.url).origin;
    const gapMs =
      source.type === 'energy-ks' || source.type === 'kolybude' ? HTTP.htmlRequestGapMs : HTTP.requestGapMs;
    const prev = lastByOrigin.get(origin);
    if (prev !== undefined) {
      const wait = gapMs - (Date.now() - prev);
      if (wait > 0) await sleep(wait);
    }
    lastByOrigin.set(origin, Date.now());
  };
}

/** @param {string[]} args @returns {string[]} */
function selectRegions(args) {
  if (args.length === 0) return Object.keys(REGIONS);
  const unknown = args.filter((key) => !Object.hasOwn(REGIONS, key));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown region(s): ${unknown.join(', ')}. Available: ${Object.keys(REGIONS).join(', ')}`,
    );
  }
  return [...new Set(args)];
}

async function main() {
  const keys = selectRegions(process.argv.slice(2));
  logger.info(`Parsing ${keys.length} region(s)...\n`);

  const beforeSource = createOriginThrottle();
  const circuitBreaker = createOriginCircuitBreaker();
  const failed = [];
  const skipped = [];

  for (const key of keys) {
    const region = REGIONS[key];
    logger.info(`▶ ${region.name} (${key})`);

    try {
      const outcome = await fetchRegion(region, { beforeSource, circuitBreaker, logger });
      if (outcome.status === 'unavailable') {
        skipped.push(key);
        logger.warn('no public GPV source available — skipped (previous file kept)');
        continue;
      }
      if (outcome.status === 'not-published') {
        // Keep the previous file instead of overwriting it with empty/guessed data.
        skipped.push(key);
        logger.warn("today's schedule is not published yet — previous file kept");
        continue;
      }
      const state = await saveRegion(OUTPUT_DIR, key, outcome.result);
      const days = Object.keys(outcome.result.fact.data).length;
      logger.info(`  ✓ ${state} [${outcome.source}] (${region.queues.length} queues, ${days} day(s))`);
    } catch (err) {
      failed.push(key);
      logger.error(`${key}: ${err.name}: ${err.message}`);
    }
  }

  logger.info(
    `\nDone: ${keys.length - failed.length - skipped.length} ok, ${skipped.length} skipped, ${failed.length} failed.`,
  );
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
