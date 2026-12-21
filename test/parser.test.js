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

  it('detects not-published and emergency (GAV) notices for today', () => {
    const html = energyKsPage({ todayBody: '<p>Графік на сьогодні ще не опубліковано.</p>' });
    assert.equal(parseEnergyKsPage(html, TODAY).status, 'not-published');

    const gav = energyKsPage({
      todayBody: '<p>Діють аварійні відключення (ГАВ), погодинні графіки тимчасово не діють.</p>',
    });
    assert.equal(parseEnergyKsPage(gav, TODAY).status, 'not-published');
  });

  it('rolls over to #zavtra right after midnight when #sogodni still shows yesterday', () => {
    const rolledPublished = energyKsPage({
      todayDate: '17.12.2026',
      tomorrowDate: '18.12.2026',
      todayBody: '<ul class="sched-list"><li><b>Група 1.1</b>: без світла 01:00–02:00</li></ul>',
      tomorrowBody: '<ul class="sched-list"><li><b>Група 1.1</b>: без світла 08:00–10:00</li></ul>',
    });
    const parsed = parseEnergyKsPage(rolledPublished, TODAY);
    assert.equal(parsed.status, 'published');
    assert.deepEqual(parsed.todayQueues['1.1'], [
      { start: 0, end: 480, isOn: true },
      { start: 480, end: 600, isOn: false },
      { start: 600, end: 1440, isOn: true },
    ]);
    assert.equal(parsed.tomorrowQueues, null);

    const rolledEmpty = energyKsPage({
      todayDate: '17.12.2026',
      tomorrowDate: '18.12.2026',
      todayBody: '<ul class="sched-list"><li><b>Група 1.1</b>: без світла 01:00–02:00</li></ul>',
      tomorrowBody: '<p>Графік на завтра ще не опубліковано.</p>',
    });
    assert.equal(parseEnergyKsPage(rolledEmpty, TODAY).status, 'not-published');
  });

  it('throws on 2-day-stale date mismatch or unknown layout', () => {
    const stale = energyKsPage({
      todayDate: '16.12.2026',
      tomorrowDate: '17.12.2026',
      todayBody: '<ul class="sched-list"><li><b>Група 1.1</b>: відключень за графіком немає</li></ul>',
    });
    assert.throws(() => parseEnergyKsPage(stale, TODAY), LayoutChangedError);
    assert.throws(() => parseEnergyKsPage('<html></html>', TODAY), LayoutChangedError);
  });
});

describe('parseKolybudePage', () => {
  it('prefers JSON-LD dateModified and ignores extra operators and Pd queues', () => {
    const html = kolybudePage({
      dateModified: '2026-12-18T14:40:20.000Z',
      updated: 'оновлено 16:40',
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

    const parsed = parseKolybudePage(html, TODAY, NOW);
    assert.equal(parsed.status, 'published');
    assert.equal(parsed.updatedAt, '2026-12-18T14:40:20.000Z');
    assert.deepEqual(Object.keys(parsed.todayQueues), ['1.1', '1.2']);
    assert.equal(parsed.tomorrowQueues, null);
  });

  it('parses all text update timestamp formats when JSON-LD is absent', () => {
    const items = '<ul><li><a href="/t/cherha-1-1">Черга 1.1</a>: відключень не передбачено</li></ul>';
    assert.equal(
      parseKolybudePage(kolybudePage({ updated: 'оновлено 16:40', todayItems: items }), TODAY, NOW).updatedAt,
      '2026-12-18T14:40:00.000Z',
    );
    assert.equal(
      parseKolybudePage(kolybudePage({ updated: 'оновлено 17.12 20:47', todayItems: items }), TODAY, NOW)
        .updatedAt,
      '2026-12-17T18:47:00.000Z',
    );
    assert.equal(
      parseKolybudePage(
        kolybudePage({ updated: 'Оновлено 18 грудня о 16:40.', todayItems: items }),
        TODAY,
        NOW,
      ).updatedAt,
      '2026-12-18T14:40:00.000Z',
    );
  });

  it('rejects stale heading date and throws on missing heading', () => {
    const stale = kolybudePage({
      heading: 'Графік по чергах на сьогодні, 16 грудня 2026 — Тест',
      todayItems: '<ul><li><a href="/t/cherha-1-1">Черга 1.1</a>: відключень не передбачено</li></ul>',
    });
    assert.throws(() => parseKolybudePage(stale, TODAY, NOW), LayoutChangedError);
    assert.throws(() => parseKolybudePage('<html><body>nope</body></html>', TODAY, NOW), LayoutChangedError);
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

  it('clips cross-midnight intervals cleanly across today and tomorrow', () => {
    const doc = {
      updatedAt: '2026-12-18T16:19:20+02:00',
      status: { ok: true, code: 'ok' },
      schedules: {
        1.1: {
          intervals: [{ start: '2026-12-18T22:00:00+02:00', end: '2026-12-19T02:00:00+02:00', kind: 'off' }],
        },
        1.2: { intervals: [] },
      },
    };
    const parsed = parseMrkaktuzJson(doc, TEST_REGION, TODAY);
    assert.deepEqual(parsed.todayQueues['1.1'], [
      { start: 0, end: 1320, isOn: true },
      { start: 1320, end: 1440, isOn: false },
    ]);
    assert.deepEqual(parsed.tomorrowQueues['1.1'], [
      { start: 0, end: 120, isOn: false },
      { start: 120, end: 1440, isOn: true },
    ]);
  });

  it('rejects status.ok !== true', () => {
    assert.throws(
      () => parseMrkaktuzJson({ status: { ok: false }, schedules: {} }, TEST_REGION, TODAY),
      DataValidationError,
    );
  });
});
