import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HTTP, REGIONS } from './config.js';
import { createOriginCircuitBreaker, fetchRegion, mapWithConcurrency } from './schedule.js';
import { saveRegion } from './store.js';

const OUTPUT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'output');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Concurrency-safe per-origin throttle: serializes pacing per origin so HTML
 * hosts (kolybude.com) never see parallel bursts even when multiple regions run
 * concurrently, while CDN JSON fetches stay fast.
 */
function createOriginThrottle() {
  /** @type {Map<string, Promise<void>>} */
  const queueByOrigin = new Map();
  /** @type {Map<string, number>} */
  const lastByOrigin = new Map();

  /** @param {import('./config.js').RegionSource} source */
  return (source) => {
    const origin = new URL(source.url).origin;
    const gapMs = source.type === 'kolybude' ? HTTP.htmlRequestGapMs : HTTP.requestGapMs;
    const prev = queueByOrigin.get(origin) ?? Promise.resolve();

    const turn = prev.then(async () => {
      const last = lastByOrigin.get(origin);
      if (last !== undefined) {
        const wait = gapMs - (Date.now() - last);
        if (wait > 0) await sleep(wait);
      }
      lastByOrigin.set(origin, Date.now());
    });

    queueByOrigin.set(
      origin,
      turn.catch(() => {}),
    );
    return turn;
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
  console.log(`Parsing ${keys.length} region(s)...\n`);

  const beforeSource = createOriginThrottle();
  const circuitBreaker = createOriginCircuitBreaker();

  // Process regions with bounded concurrency, buffering each region's log lines
  // so CI output stays deterministic and easy to read.
  const outcomes = await mapWithConcurrency(keys, HTTP.regionConcurrency, async (key) => {
    const region = REGIONS[key];
    /** @type {{ level: 'info' | 'warn' | 'error', text: string }[]} */
    const logs = [{ level: 'info', text: `▶ ${region.name} (${key})` }];
    const logger = {
      info: (msg) => logs.push({ level: 'info', text: msg }),
      warn: (msg) => logs.push({ level: 'warn', text: `  ⚠ ${msg}` }),
      error: (msg) => logs.push({ level: 'error', text: `  ✗ ${msg}` }),
    };

    try {
      const outcome = await fetchRegion(region, { beforeSource, circuitBreaker, logger });
      if (outcome.status === 'unavailable') {
        logger.warn('no public GPV source available — skipped (previous file kept)');
        return { key, status: 'skipped', logs };
      }
      if (outcome.status === 'not-published') {
        logger.warn("today's schedule is not published yet — previous file kept");
        return { key, status: 'skipped', logs };
      }
      const state = await saveRegion(OUTPUT_DIR, key, outcome.result);
      const days = Object.keys(outcome.result.fact.data).length;
      logger.info(`  ✓ ${state} [${outcome.source}] (${region.queues.length} queues, ${days} day(s))`);
      return { key, status: 'ok', logs };
    } catch (err) {
      logger.error(`${key}: ${err.name}: ${err.message}`);
      return { key, status: 'failed', logs };
    }
  });

  let ok = 0;
  let skipped = 0;
  let failed = 0;
  for (const item of outcomes) {
    if (item.status === 'ok') ok++;
    else if (item.status === 'skipped') skipped++;
    else failed++;

    for (const entry of item.logs) {
      if (entry.level === 'error') console.error(entry.text);
      else if (entry.level === 'warn') console.warn(entry.text);
      else console.log(entry.text);
    }
  }

  console.log(`\nDone: ${ok} ok, ${skipped} skipped, ${failed} failed.`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
