import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DataValidationError, LayoutChangedError } from '../src/errors.js';
import {
  normalizeQueueId,
  parseEnergyKsPage,
  parseFactJson,
  parseKolybudePage,
  parseMrkaktuzJson,
} from '../src/parser.js';
import { kyivMidnightTimestamp } from '../src/time.js';
import { energyKsPage, factJsonDoc, kolybudePage } from './helpers.js';

const TODAY = { year: 2026, month: 12, day: 18 };
const TODAY_TS = kyivMidnightTimestamp(TODAY);
const TOMORROW_TS = kyivMidnightTimestamp({ year: 2026, month: 12, day: 19 });
const NOW = new Date('2026-12-18T15:00:00Z'); // 17:00 Kyiv
const TEST_REGION = { key: 'test-oblast', name: 'Test', path: 'test-oblast', queues: ['1.1', '1.2'] };

describe('normalizeQueueId', () => {
  it('keeps N.M ids and maps Chernivtsi 1..12 to 1.1..6.2', () => {
    assert.equal(normalizeQueueId('1.1'), '1.1');
    assert.equal(normalizeQueueId('60.1'), '60.1');
    assert.equal(normalizeQueueId('1'), '1.1');
    assert.equal(normalizeQueueId('2'), '1.2');
    assert.equal(normalizeQueueId('3'), '2.1');
    assert.equal(normalizeQueueId('12'), '6.2');
    assert.equal(normalizeQueueId('13'), null);
    assert.equal(normalizeQueueId('УЗ 1.1'), null);
  });
});

describe('parseEnergyKsPage', () => {
  it('parses grouped queues, no-outages rows, dateModified, and ignores UZ / CEK', () => {
    const html = energyKsPage({
      todayBody: `
        <ul class="sched-list">
          <li><b>Групи 1.1, 1.2</b>: без світла 00:00–01:30, 18:00–24:00</li>
          <li><b>Група 2.1</b>: відключень за графіком немає</li>
        </ul>
        <details class="sched-more">
          <summary>Групи Укрзалізниці (УЗ)</summary>
          <ul class="sched-list"><li><b>Група УЗ 1.1</b>: без світла 05:00–07:00</li></ul>
        </details>
        <h3>Групи ЦЕК</h3>
        <ul class="sched-list"><li><b>Група ЦЕК 1.1</b>: без світла 06:00–08:00</li></ul>
      `,
      tomorrowBody: `
        <ul class="sched-list">
          <li><b>Група 1.1</b>: без світла 08:00–10:00</li>
          <li><b>Група 1.2</b>: відключень за графіком немає</li>
        </ul>
      `,
    });

    const parsed = parseEnergyKsPage(html, TODAY);
    assert.equal(parsed.status, 'published');
    assert.equal(parsed.updatedAt, '2026-12-18T14:40:00.000Z');
    assert.deepEqual(Object.keys(parsed.todayQueues), ['1.1', '1.2', '2.1']);
    assert.deepEqual(parsed.todayQueues['1.1'], [
      { start: 0, end: 90, isOn: false },
      { start: 90, end: 1080, isOn: true },
      { start: 1080, end: 1440, isOn: false },
    ]);
    assert.deepEqual(parsed.todayQueues['2.1'], [{ start: 0, end: 1440, isOn: true }]);
    assert.deepEqual(Object.keys(parsed.tomorrowQueues), ['1.1', '1.2']);
  });

  it('maps Chernivtsi "Група 1..12" to 1.1..6.2', () => {
    const html = energyKsPage({
      todayBody: `
        <ul class="sched-list">
          <li><b>Група 1</b>: без світла 01:00–04:00</li>
          <li><b>Група 2</b>: відключень за графіком немає</li>
        </ul>
      `,
    });
    const parsed = parseEnergyKsPage(html, TODAY);
    assert.deepEqual(Object.keys(parsed.todayQueues), ['1.1', '1.2']);
  });

  it('treats UZ-only tomorrow section as tomorrow not published', () => {
    const html = energyKsPage({
      todayBody: '<ul class="sched-list"><li><b>Група 1.1</b>: відключень за графіком немає</li></ul>',
      tomorrowBody: `
        <details class="sched-more">
          <summary>Групи Укрзалізниці (УЗ)</summary>
          <ul class="sched-list"><li><b>Група УЗ 1.1</b>: без світла 01:00–03:00</li></ul>
        </details>
      `,
    });
    const parsed = parseEnergyKsPage(html, TODAY);
    assert.equal(parsed.tomorrowQueues, null);
  });

  it('detects not-published notice for today', () => {
    const html = energyKsPage({ todayBody: '<p>Графік на сьогодні ще не опубліковано.</p>' });
    assert.equal(parseEnergyKsPage(html, TODAY).status, 'not-published');
  });

  it('throws on date mismatch or unknown layout', () => {
    const stale = energyKsPage({
      todayDate: '17.12.2026',
      todayBody: '<ul class="sched-list"><li><b>Група 1.1</b>: відключень за графіком немає</li></ul>',
    });
    assert.throws(() => parseEnergyKsPage(stale, TODAY), LayoutChangedError);
    assert.throws(() => parseEnergyKsPage('<html></html>', TODAY), LayoutChangedError);
  });
});

describe('parseKolybudePage', () => {
  it('parses today queues, Ukrainian update timestamp, ignores extra operators and Pd queues', () => {
    const html = kolybudePage({
      todayItems: `
        <h3>Миколаївобленерго</h3>
        <ul>
          <li><a href="/test/cherha-1-1">Черга 1.1</a>: 00:00–01:30, 18:00–24:00</li>
          <li><a href="/test/cherha-1-2">Черга 1.2</a>: відключень не передбачено</li>
          <li><a href="/test/cherha-1-1-pd">Черга 1.1 Пд</a>: 03:30–06:00</li>
        </ul>
      `,
      extraOperator: `
        <h3>Атомсервіс</h3>
        <ul>
          <li><a href="/test/cherha-1-1-atom">Черга 1.1</a>: 07:00–11:00</li>
        </ul>
      `,
    });

    const parsed = parseKolybudePage(html, TODAY);
    assert.equal(parsed.status, 'published');
    assert.equal(parsed.updatedAt, '2026-12-18T14:40:00.000Z');
    assert.deepEqual(Object.keys(parsed.todayQueues), ['1.1', '1.2']);
    assert.equal(parsed.tomorrowQueues, null);
  });

  it('throws on missing heading', () => {
    assert.throws(() => parseKolybudePage('<html><body>nope</body></html>', TODAY), LayoutChangedError);
  });
});

describe('parseFactJson', () => {
  it('normalizes UTC-midnight day keys and maps mfirst/msecond/maybe to strict slot values', () => {
    const utcMidnight = Date.UTC(2026, 11, 18, 0, 0, 0) / 1000;
    const doc = factJsonDoc({
      todayTs: utcMidnight,
      tomorrowTs: TOMORROW_TS,
      overrides: {
        1.1: { 1: 'no', 2: 'mfirst', 3: 'msecond', 4: 'maybe' },
      },
    });
    const parsed = parseFactJson(doc, TEST_REGION, TODAY, NOW);
    assert.equal(parsed.tomorrow, true);
    assert.equal(parsed.updatedAt, '2026-12-18T14:34:00.000Z');
    assert.deepEqual(Object.keys(parsed.days).map(Number), [TODAY_TS, TOMORROW_TS]);
    assert.equal(parsed.days[TODAY_TS]['GPV1.1']['1'], 'no');
    assert.equal(parsed.days[TODAY_TS]['GPV1.1']['2'], 'first');
    assert.equal(parsed.days[TODAY_TS]['GPV1.1']['3'], 'second');
    assert.equal(parsed.days[TODAY_TS]['GPV1.1']['4'], 'no');
  });

  it('falls back to lastUpdated when fact.update is erroneously in the future', () => {
    const doc = factJsonDoc({
      todayTs: TODAY_TS,
      update: '18.12.2026 22:20',
      lastUpdated: '2026-12-18T14:00:00.000Z',
    });
    const parsed = parseFactJson(doc, TEST_REGION, TODAY, NOW);
    assert.equal(parsed.updatedAt, '2026-12-18T14:00:00.000Z');
  });

  it('rejects stale feed missing today or unexpected slot value', () => {
    const stale = factJsonDoc({ todayTs: kyivMidnightTimestamp({ year: 2026, month: 12, day: 17 }) });
    assert.throws(() => parseFactJson(stale, TEST_REGION, TODAY, NOW), DataValidationError);

    const badSlot = factJsonDoc({ todayTs: TODAY_TS, overrides: { 1.1: { 1: 'weird' } } });
    assert.throws(() => parseFactJson(badSlot, TEST_REGION, TODAY, NOW), DataValidationError);
  });
});

describe('parseMrkaktuzJson', () => {
  it('converts ISO off/possible intervals into contiguous full-day intervals', () => {
    const doc = {
      updatedAt: '2026-12-18T16:19:20+02:00',
      status: { ok: true, code: 'ok' },
      schedules: {
        1.1: {
          intervals: [
            { start: '2026-12-18T00:00:00+02:00', end: '2026-12-18T00:30:00+02:00', kind: 'possible' },
            { start: '2026-12-18T00:30:00+02:00', end: '2026-12-18T01:30:00+02:00', kind: 'off' },
          ],
        },
        1.2: { intervals: [] },
      },
    };
    const parsed = parseMrkaktuzJson(doc, TEST_REGION, TODAY);
    assert.equal(parsed.updatedAt, '2026-12-18T14:19:20.000Z');
    assert.deepEqual(parsed.todayQueues['1.1'], [
      { start: 0, end: 90, isOn: false },
      { start: 90, end: 1440, isOn: true },
    ]);
    assert.deepEqual(parsed.todayQueues['1.2'], [{ start: 0, end: 1440, isOn: true }]);
    assert.equal(parsed.tomorrowQueues, null);
  });

  it('rejects status.ok !== true', () => {
    assert.throws(
      () => parseMrkaktuzJson({ status: { ok: false }, schedules: {} }, TEST_REGION, TODAY),
      DataValidationError,
    );
  });
});
