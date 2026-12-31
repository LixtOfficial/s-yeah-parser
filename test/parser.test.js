import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DataValidationError, LayoutChangedError } from '../src/errors.js';
import { normalizeQueueId, parseFactJson, parseKolybudePage, parseSvitlobotQueues } from '../src/parser.js';
import { kyivMidnightTimestamp } from '../src/time.js';
import { allYesHours, factJsonDoc, kolybudePage } from './helpers.js';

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

  it('handles midnight rollover cleanly (uses tomorrowH2 or returns not-published when yesterday cached)', () => {
    const rolledWithTomorrow = kolybudePage({
      heading: 'Графік по чергах на сьогодні, 17 грудня 2026 — Тест',
      todayItems: '<ul><li><a href="/t/cherha-1-1">Черга 1.1</a>: 01:00–02:00</li></ul>',
      tomorrowSection: `
        <h2>Графік по чергах на завтра, 18 грудня 2026 — Тест</h2>
        <ul><li><a href="/t/cherha-1-1">Черга 1.1</a>: 08:00–10:00</li></ul>
      `,
    });
    const parsed = parseKolybudePage(rolledWithTomorrow, TODAY, NOW);
    assert.equal(parsed.status, 'published');
    assert.deepEqual(parsed.todayQueues['1.1'], [
      { start: 0, end: 480, isOn: true },
      { start: 480, end: 600, isOn: false },
      { start: 600, end: 1440, isOn: true },
    ]);

    const rolledWithoutTomorrow = kolybudePage({
      heading: 'Графік по чергах на сьогодні, 17 грудня 2026 — Тест',
      todayItems: '<ul><li><a href="/t/cherha-1-1">Черга 1.1</a>: 01:00–02:00</li></ul>',
    });
    assert.equal(parseKolybudePage(rolledWithoutTomorrow, TODAY, NOW).status, 'not-published');
  });

  it('detects emergency outage (GAV) and per-queue "графік ще не опублікували" notices as not-published', () => {
    const gav = kolybudePage({
      todayItems: '<p>Діють аварійні відключення (ГАВ), погодинні графіки тимчасово не діють.</p>',
    });
    assert.equal(parseKolybudePage(gav, TODAY, NOW).status, 'not-published');

    const perQueue = kolybudePage({
      todayItems: `
        <ul>
          <li><a href="/t/cherha-1-1">Черга 1.1</a>: графік ще не опублікували</li>
          <li><a href="/t/cherha-1-2">Черга 1.2</a>: графік ще не опублікували</li>
        </ul>
      `,
    });
    assert.equal(parseKolybudePage(perQueue, TODAY, NOW).status, 'not-published');
  });

  it('rejects 2-day-stale heading date and throws on missing heading', () => {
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
    assert.equal(parsed.days[TODAY_TS]['GPV1.1']['4'], 'yes');
  });

  it('maps Chernivtsi GPV1..GPV12 and plain 1..12 keys to canonical GPV1.1..GPV6.2', () => {
    const docGpv = {
      lastUpdated: '2026-12-18T14:00:00.000Z',
      fact: { data: { [TODAY_TS]: { GPV1: allYesHours({ 1: 'no' }), GPV2: allYesHours() } } },
    };
    const p1 = parseFactJson(docGpv, TEST_REGION, TODAY, NOW);
    assert.equal(p1.days[TODAY_TS]['GPV1.1']['1'], 'no');
    assert.equal(p1.days[TODAY_TS]['GPV1.2']['1'], 'yes');

    const docPlain = {
      lastUpdated: '2026-12-18T14:00:00.000Z',
      fact: { data: { [TODAY_TS]: { 1: allYesHours({ 2: 'first' }), 2: allYesHours() } } },
    };
    const p2 = parseFactJson(docPlain, TEST_REGION, TODAY, NOW);
    assert.equal(p2.days[TODAY_TS]['GPV1.1']['2'], 'first');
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

describe('parseSvitlobotQueues', () => {
  const zeroSlots = () => new Array(24).fill(0);

  it('maps 0/1/2/3 slots to yes/no/first/second and includes tomorrow when all queues have it', () => {
    const slots1 = zeroSlots();
    slots1[0] = 1; // no
    slots1[1] = 2; // first
    slots1[2] = 3; // second

    const docs = {
      1.1: {
        updated_at: '2026-12-18T16:10:00+02:00',
        source_updated_at: '2026-12-18T16:05:00+02:00',
        days: [
          { date: '2026-12-18', slots: slots1 },
          { date: '2026-12-19', slots: zeroSlots() },
        ],
      },
      1.2: {
        updated_at: '2026-12-18T16:20:00+02:00',
        days: [
          { date: '2026-12-18', slots: zeroSlots() },
          { date: '2026-12-19', slots: zeroSlots() },
        ],
      },
    };

    const parsed = parseSvitlobotQueues(docs, TEST_REGION, TODAY);
    assert.equal(parsed.status, 'published');
    assert.equal(parsed.tomorrow, true);
    assert.equal(parsed.updatedAt, '2026-12-18T14:20:00.000Z');
    assert.deepEqual(Object.keys(parsed.days).map(Number), [TODAY_TS, TOMORROW_TS]);
    assert.equal(parsed.days[TODAY_TS]['GPV1.1']['1'], 'no');
    assert.equal(parsed.days[TODAY_TS]['GPV1.1']['2'], 'first');
    assert.equal(parsed.days[TODAY_TS]['GPV1.1']['3'], 'second');
    assert.equal(parsed.days[TODAY_TS]['GPV1.1']['4'], 'yes');
  });

  it('returns not-published when today slots are null and rejects invalid slot numbers', () => {
    const notPublished = {
      1.1: { updated_at: '2026-12-18T16:00:00+02:00', days: [{ date: '2026-12-18', slots: null }] },
      1.2: { updated_at: '2026-12-18T16:00:00+02:00', days: [{ date: '2026-12-18', slots: zeroSlots() }] },
    };
    assert.equal(parseSvitlobotQueues(notPublished, TEST_REGION, TODAY).status, 'not-published');

    const badVal = zeroSlots();
    badVal[5] = 9;
    const badDocs = {
      1.1: { updated_at: '2026-12-18T16:00:00+02:00', days: [{ date: '2026-12-18', slots: badVal }] },
      1.2: { updated_at: '2026-12-18T16:00:00+02:00', days: [{ date: '2026-12-18', slots: zeroSlots() }] },
    };
    assert.throws(() => parseSvitlobotQueues(badDocs, TEST_REGION, TODAY), DataValidationError);
  });
});
