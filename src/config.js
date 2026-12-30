export const TIMEZONE = 'Europe/Kyiv';

export const OUTAGE_DATA_UA_BASE =
  'https://raw.githubusercontent.com/uapowerguardkit/outage-data-ua/main/data';
export const OE_OUTAGE_DATA_BASE = 'https://raw.githubusercontent.com/yaroslav2901/OE_OUTAGE_DATA/main/data';
export const EOS_UA_BASE = 'https://raw.githubusercontent.com/oldevnet/eos_ua/main/data';
export const VOE_VINNYTSIA_BASE = 'https://raw.githubusercontent.com/vn-progr/gpv-voe-vinnytsia/main/data';
export const SVITLOBOT_BASE = 'https://raw.githubusercontent.com/Svitlobot-official/timetables/main';
export const KOLYBUDE_BASE = 'https://kolybude.com';

export const ALLOWED_ORIGINS = Object.freeze([
  new URL(OUTAGE_DATA_UA_BASE).origin,
  new URL(KOLYBUDE_BASE).origin,
]);

/**
 * @typedef {'fact-json' | 'kolybude' | 'svitlobot'} SourceType
 *
 * @typedef {object} RegionSource
 * @property {SourceType} type
 * @property {string} label               Short source label for logs
 * @property {string} url                 Full URL (or base dir URL for `svitlobot`)
 * @property {boolean} [plainQueueFiles]  For `svitlobot`: map 1.1..6.2 -> 1.json..12.json (Chernivtsi)
 *
 * @typedef {object} Region
 * @property {string} key       CLI/output key
 * @property {string} name      Human-readable name
 * @property {string} path      Output regionId (kept equal to key for format compatibility)
 * @property {string[]} queues  Queue ids that MUST be present on a published page
 * @property {readonly RegionSource[]} sources  Ordered primary + fallback sources (empty = unavailable/skip)
 */

/** Queue ids like "1.1", "1.2", ... "N.2" */
const subqueues = (count) =>
  Array.from({ length: count * 2 }, (_, i) => `${Math.floor(i / 2) + 1}.${(i % 2) + 1}`);

/** Queues with only subqueue ".1", e.g. Kyiv (60) and Dnipro DTEK (18) */
const singleSubqueues = (count) => Array.from({ length: count }, (_, i) => `${i + 1}.1`);

/** @returns {RegionSource} */
const outageDataUa = (file) =>
  Object.freeze({
    type: 'fact-json',
    label: 'outage-data-ua',
    url: `${OUTAGE_DATA_UA_BASE}/${file}.json`,
  });

/** @returns {RegionSource} */
const oeOutageData = (file) =>
  Object.freeze({
    type: 'fact-json',
    label: 'OE_OUTAGE_DATA',
    url: `${OE_OUTAGE_DATA_BASE}/${file}.json`,
  });

/** @returns {RegionSource} */
const eosUa = (file) =>
  Object.freeze({
    type: 'fact-json',
    label: 'oldevnet/eos_ua',
    url: `${EOS_UA_BASE}/${file}.json`,
  });

/** @returns {RegionSource} */
const voeVinnytsia = () =>
  Object.freeze({
    type: 'fact-json',
    label: 'gpv-voe-vinnytsia',
    url: `${VOE_VINNYTSIA_BASE}/Vinnytsiaoblenerho.json`,
  });

/** @returns {RegionSource} */
const kolybude = (slug) =>
  Object.freeze({
    type: 'kolybude',
    label: 'kolybude.com',
    url: `${KOLYBUDE_BASE}/${slug}`,
  });

/** @returns {RegionSource} */
const svitlobot = (slug, plainQueueFiles = false) =>
  Object.freeze({
    type: 'svitlobot',
    label: 'Svitlobot',
    url: `${SVITLOBOT_BASE}/${slug}`,
    plainQueueFiles,
  });

/** @returns {Region} */
const region = (key, name, sources, queues = subqueues(6)) => ({
  key,
  name,
  path: key,
  queues,
  sources: Object.freeze(sources),
});

const list = [
  region('kyiv', 'Київ', [outageDataUa('kyiv'), kolybude('kyiv'), svitlobot('kyiv')], singleSubqueues(60)),
  region('kirovohradska-oblast', 'Кіровоградська область', [
    outageDataUa('kirovohrad'),
    eosUa('Kirovohradoblenerho'),
    kolybude('kropyvnytskyi'),
    svitlobot('kirovohrad'),
  ]),
  region('kharkivska-oblast', 'Харківська область', [
    outageDataUa('kharkiv'),
    oeOutageData('Kharkivoblenerho'),
    kolybude('kharkiv'),
    svitlobot('kharkiv'),
  ]),
  region('cherkaska-oblast', 'Черкаська область', [
    outageDataUa('cherkasy'),
    oeOutageData('Cherkasyoblenergo'),
    kolybude('cherkasy'),
    svitlobot('cherkasy'),
  ]),
  region('volynska-oblast', 'Волинська область', [
    outageDataUa('volyn'),
    eosUa('Volynoblenerho'),
    kolybude('lutsk'),
    svitlobot('volyn'),
  ]),
  region('sumska-oblast', 'Сумська область', [
    outageDataUa('sumy'),
    eosUa('Sumyoblenerho'),
    kolybude('sumy'),
    svitlobot('sumy'),
  ]),
  region('mykolaivska-oblast', 'Миколаївська область', [
    outageDataUa('mykolaiv'),
    eosUa('Mykolaivoblenerho'),
    kolybude('mykolaiv'),
    svitlobot('mykolaiv'),
  ]),
  // Kherson Oblast currently has no public GPV schedule source; skipped without failing workflow.
  region('khersonska-oblast', 'Херсонська область', []),
  region('chernivetska-oblast', 'Чернівецька область', [
    outageDataUa('chernivtsi'),
    eosUa('Chernivtsioblenerho'),
    kolybude('chernivtsi'),
    svitlobot('chernivtsi', true),
  ]),
  region('kyivska-oblast', 'Київська область', [
    outageDataUa('kyiv-region'),
    kolybude('kyiv-oblast'),
    svitlobot('kyiv_oblast'),
  ]),
  region('vinnytska-oblast', 'Вінницька область', [
    voeVinnytsia(),
    outageDataUa('vinnytsia'),
    eosUa('Vinnytsiaoblenerho'),
    kolybude('vinnytsia'),
    svitlobot('vinnytsia'),
  ]),
  region(
    'dnipropetrovska-oblast',
    'Дніпропетровська область',
    [outageDataUa('dnipro'), kolybude('dnipro'), svitlobot('dnipro_dtek')],
    singleSubqueues(18),
  ),
  region('zhytomyrska-oblast', 'Житомирська область', [
    outageDataUa('zhytomyr'),
    oeOutageData('Zhytomyroblenergo'),
    kolybude('zhytomyr'),
    svitlobot('zhytomyr'),
  ]),
  region('zakarpatska-oblast', 'Закарпатська область', [
    outageDataUa('zakarpattia'),
    oeOutageData('Zakarpattiaoblenerho'),
    kolybude('uzhhorod'),
    svitlobot('zakarpattia'),
  ]),
  region('zaporizka-oblast', 'Запорізька область', [
    outageDataUa('zaporizhzhia'),
    oeOutageData('Zaporizhzhiaoblenergo'),
    kolybude('zaporizhzhia'),
    svitlobot('zaporizhzhia'),
  ]),
  region('ivano-frankivska-oblast', 'Івано-Франківська область', [
    outageDataUa('ivano-frankivsk'),
    oeOutageData('Prykarpattiaoblenerho'),
    kolybude('ivano-frankivsk'),
    svitlobot('ivano_frankivsk'),
  ]),
  region('lvivska-oblast', 'Львівська область', [
    outageDataUa('lviv'),
    oeOutageData('Lvivoblenerho'),
    kolybude('lviv'),
    svitlobot('lviv'),
  ]),
  region('odeska-oblast', 'Одеська область', [outageDataUa('odesa'), kolybude('odesa'), svitlobot('odesa')]),
  region('poltavska-oblast', 'Полтавська область', [
    outageDataUa('poltava'),
    oeOutageData('Poltavaoblenergo'),
    kolybude('poltava'),
    svitlobot('poltava'),
  ]),
  region('rivnenska-oblast', 'Рівненська область', [
    outageDataUa('rivne'),
    oeOutageData('Rivneoblenergo'),
    kolybude('rivne'),
    svitlobot('rivne'),
  ]),
  region('ternopilska-oblast', 'Тернопільська область', [
    outageDataUa('ternopil'),
    oeOutageData('Ternopiloblenerho'),
    kolybude('ternopil'),
    svitlobot('ternopil'),
  ]),
  region('khmelnytska-oblast', 'Хмельницька область', [
    outageDataUa('khmelnytskyi'),
    oeOutageData('Khmelnytskoblenerho'),
    kolybude('khmelnytskyi'),
    svitlobot('khmelnytskyi'),
  ]),
  region('chernihivska-oblast', 'Чернігівська область', [
    outageDataUa('chernihiv'),
    oeOutageData('Chernihivoblenergo'),
    kolybude('chernihiv'),
    svitlobot('chernihiv'),
  ]),
];

/** @type {Readonly<Record<string, Region>>} */
export const REGIONS = Object.freeze(Object.fromEntries(list.map((r) => [r.key, Object.freeze(r)])));

/** Network & concurrency behaviour */
export const HTTP = Object.freeze({
  timeoutMs: 12_000,
  retries: 2,
  baseDelayMs: 1_000,
  maxRetryAfterMs: 30_000,
  circuitBreakerThreshold: 2,
  maxBytes: 5 * 1024 * 1024,
  /** Max regions fetched concurrently (HTML hosts remain strictly serialized by origin) */
  regionConcurrency: 4,
  /** Max per-queue JSON files fetched concurrently for Svitlobot fallback */
  svitlobotConcurrency: 6,
  /** Polite gap between requests to HTML sites (ms) */
  htmlRequestGapMs: 800,
  /** Short gap between GitHub raw CDN requests (ms) */
  requestGapMs: 25,
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
});
