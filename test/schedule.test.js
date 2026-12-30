import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HttpError, NetworkError } from '../src/errors.js';
import { createOriginCircuitBreaker, fetchRegion } from '../src/schedule.js';
import { saveRegion } from '../src/store.js';
import { kyivMidnightTimestamp } from '../src/time.js';
import { factJsonDoc, kolybudePage } from './helpers.js';

const NOW = () => new Date('2026-12-18T15:00:00Z'); // 17:00 Kyiv
const TODAY_TS = kyivMidnightTimestamp({ year: 2026, month: 12, day: 18 });
const TOMORROW_TS = kyivMidnightTimestamp({ year: 2026, month: 12, day: 19 });
const silentLogger = { warn() {}, info() {} };

const hybridRegion = {
  key: 'test-oblast',
  name: 'Test',
  path: 'test-oblast',
  queues: ['1.1', '1.2'],
  sources: [
    {
      type: 'fact-json',
      label: 'outage-data-ua',
      url: 'https://raw.githubusercontent.com/uapowerguardkit/outage-data-ua/main/data/test.json',
    },
    { type: 'kolybude', label: 'kolybude.com', url: 'https://kolybude.com/test' },
    {
      type: 'mrkaktuz',
      label: 'mrkaktuz/outages-data',
      url: 'https://raw.githubusercontent.com/mrkaktuz/outages-data/data/test.json',
    },
  ],
};

describe('fetchRegion', () => {
  it('returns unavailable when region has no configured sources (e.g. Kherson)', async () => {
    const res = await fetchRegion({ ...hybridRegion, sources: [] }, { now: NOW });
    assert.deepEqual(res, { status: 'unavailable' });
  });

  it('uses primary fact-json source when healthy', async () => {
    const out = await fetchRegion(hybridRegion, {
      fetchJsonDoc: async () =>
        factJsonDoc({
          todayTs: TODAY_TS,
          tomorrowTs: TOMORROW_TS,
          overrides: { 1.1: { 1: 'no', 2: 'mfirst' } },
        }),
      fetchPage: async () => {
        throw new Error('should not call HTML fallback');
      },
      now: NOW,
    });
    assert.equal(out.status, 'ok');
    assert.equal(out.source, 'outage-data-ua');
    assert.equal(out.result.regionId, 'test-oblast');
    assert.equal(out.result.fact.today, TODAY_TS);
    assert.deepEqual(Object.keys(out.result.fact.data).map(Number), [TODAY_TS, TOMORROW_TS]);
    assert.equal(out.result.fact.data[TODAY_TS]['GPV1.1']['1'], 'no');
    assert.equal(out.result.fact.data[TODAY_TS]['GPV1.1']['2'], 'first');
    assert.equal(out.result.fact.data[TODAY_TS]['GPV1.2']['1'], 'yes');
  });

  it('falls back from failed primary JSON to kolybude.com', async () => {
    const kbHtml = kolybudePage({
      dateModified: '2026-12-18T14:40:00.000Z',
      todayItems: `
        <ul>
          <li><a href="/test/cherha-1-1">Черга 1.1</a>: 00:00–01:30</li>
          <li><a href="/test/cherha-1-2">Черга 1.2</a>: відключень не передбачено</li>
        </ul>
      `,
    });
    const out = await fetchRegion(hybridRegion, {
      fetchJsonDoc: async () => {
        throw new HttpError('HTTP 503', 503);
      },
      fetchPage: async () => kbHtml,
      now: NOW,
      logger: silentLogger,
    });
    assert.equal(out.status, 'ok');
    assert.equal(out.source, 'kolybude.com');
    assert.equal(out.result.fact.update, '18.12.2026 16:40');
    assert.equal(out.result.fact.data[TODAY_TS]['GPV1.1']['1'], 'no');
    assert.equal(out.result.fact.data[TODAY_TS]['GPV1.1']['2'], 'first');
  });

  it('falls back to mrkaktuz when primary JSON and kolybude.com fail', async () => {
    const out = await fetchRegion(hybridRegion, {
      fetchJsonDoc: async (url) => {
        if (url.includes('outage-data-ua')) throw new HttpError('HTTP 503', 503);
        return {
          updatedAt: '2026-12-18T16:19:20+02:00',
          status: { ok: true, code: 'ok' },
          schedules: {
            1.1: {
              intervals: [
                { start: '2026-12-18T00:00:00+02:00', end: '2026-12-18T01:00:00+02:00', kind: 'off' },
              ],
            },
            1.2: { intervals: [] },
          },
        };
      },
      fetchPage: async () => {
        throw new HttpError('HTTP 403', 403, { retryable: false });
      },
      now: NOW,
      logger: silentLogger,
    });
    assert.equal(out.status, 'ok');
    assert.equal(out.source, 'mrkaktuz/outages-data');
    assert.equal(out.result.fact.data[TODAY_TS]['GPV1.1']['1'], 'no');
    assert.equal(out.result.fact.data[TODAY_TS]['GPV1.1']['2'], 'yes');
  });

  it('reports not-published when all sources return not-published (e.g. midnight cache lag)', async () => {
    const htmlOnlyRegion = { ...hybridRegion, sources: [hybridRegion.sources[1]] };
    const html = kolybudePage({
      heading: 'Графік по чергах на сьогодні, 17 грудня 2026 — Тест',
      todayItems: '<ul><li><a href="/t/cherha-1-1">Черга 1.1</a>: 01:00–02:00</li></ul>',
    });
    const out = await fetchRegion(htmlOnlyRegion, { fetchPage: async () => html, now: NOW });
    assert.deepEqual(out, { status: 'not-published' });
  });

  it('retries once when the Kyiv date rolls over mid-fetch and succeeds on the new date', async () => {
    const times = [
      new Date('2026-12-18T21:59:59Z'), // 23:59:59 Dec 18 Kyiv (startDate)
      new Date('2026-12-18T21:59:59Z'), // parseFactJson now()
      new Date('2026-12-18T22:00:01Z'), // 00:00:01 Dec 19 Kyiv (triggers rollover retry)
      new Date('2026-12-18T22:00:01Z'), // retry startDate = Dec 19
      new Date('2026-12-18T22:00:01Z'),
      new Date('2026-12-18T22:00:02Z'),
    ];
    let call = 0;
    const now = () => times[Math.min(call++, times.length - 1)];
    const singleSourceRegion = { ...hybridRegion, sources: [hybridRegion.sources[0]] };
    const out = await fetchRegion(singleSourceRegion, {
      fetchJsonDoc: async () => factJsonDoc({ todayTs: TODAY_TS, tomorrowTs: TOMORROW_TS }),
      now,
      logger: silentLogger,
    });
    assert.equal(out.status, 'ok');
    assert.equal(out.result.fact.today, TOMORROW_TS);
  });

  it('skips tripped origins via circuitBreaker on 403 or consecutive host failures', async () => {
    const breaker = createOriginCircuitBreaker(2);
    const region = { ...hybridRegion, sources: [hybridRegion.sources[1], hybridRegion.sources[2]] };
    let kolybudeCalls = 0;
    const fetchPage = async () => {
      kolybudeCalls++;
      throw new HttpError('HTTP 403', 403, { retryable: false });
    };
    const fetchJsonDoc = async () => ({
      updatedAt: '2026-12-18T16:19:20+02:00',
      status: { ok: true, code: 'ok' },
      schedules: { 1.1: { intervals: [] }, 1.2: { intervals: [] } },
    });

    for (let i = 0; i < 3; i++) {
      const out = await fetchRegion(region, {
        fetchPage,
        fetchJsonDoc,
        circuitBreaker: breaker,
        now: NOW,
        logger: silentLogger,
      });
      assert.equal(out.source, 'mrkaktuz/outages-data');
    }
    // 403 trips immediately on attempt 1 -> regions 2 and 3 skip kolybude.com in 0ms.
    assert.equal(kolybudeCalls, 1);

    // Consecutive network failures trip after threshold (2).
    const netBreaker = createOriginCircuitBreaker(2);
    netBreaker.recordFailure('https://kolybude.com/a', new NetworkError('timeout'));
    assert.equal(netBreaker.getOpenReason('https://kolybude.com/b'), null);
    netBreaker.recordFailure('https://kolybude.com/b', new NetworkError('timeout'));
    assert.ok(netBreaker.getOpenReason('https://kolybude.com/c'));
  });
});

describe('saveRegion', () => {
  it('writes atomically and skips unchanged content', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'parser-'));
    try {
      assert.equal(await saveRegion(dir, 'kyiv', { a: 1 }), 'written');
      assert.equal(await saveRegion(dir, 'kyiv', { a: 1 }), 'unchanged');
      assert.equal(await saveRegion(dir, 'kyiv', { a: 2 }), 'written');
      assert.deepEqual(JSON.parse(await readFile(path.join(dir, 'kyiv.json'), 'utf8')), { a: 2 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects path-traversal keys', async () => {
    await assert.rejects(saveRegion(os.tmpdir(), '../evil', {}), /Unsafe/);
  });
});
