export const TIMEZONE = 'Europe/Kyiv';

export const OUTAGE_DATA_UA_BASE =
  'https://raw.githubusercontent.com/uapowerguardkit/outage-data-ua/main/data';
export const OE_OUTAGE_DATA_BASE = 'https://raw.githubusercontent.com/yaroslav2901/OE_OUTAGE_DATA/main/data';
export const VOE_VINNYTSIA_BASE = 'https://raw.githubusercontent.com/vn-progr/gpv-voe-vinnytsia/main/data';
export const MRKAKTUZ_BASE = 'https://raw.githubusercontent.com/mrkaktuz/outages-data/data';
export const ENERGY_KS_BASE = 'https://energy.ks.ua/grafik';
export const KOLYBUDE_BASE = 'https://kolybude.com';

export const ALLOWED_ORIGINS = Object.freeze([
  new URL(OUTAGE_DATA_UA_BASE).origin,
  new URL(ENERGY_KS_BASE).origin,
  new URL(KOLYBUDE_BASE).origin,
]);

/**
 * @typedef {'fact-json' | 'mrkaktuz' | 'energy-ks' | 'kolybude'} SourceType
 *
 * @typedef {object} RegionSource
 * @property {SourceType} type
 * @property {string} label     Short source label for logs
 * @property {string} url       Full URL to fetch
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
const voeVinnytsia = () =>
  Object.freeze({
    type: 'fact-json',
    label: 'gpv-voe-vinnytsia',
    url: `${VOE_VINNYTSIA_BASE}/Vinnytsiaoblenerho.json`,
  });

/** @returns {RegionSource} */
const mrkaktuz = (file) =>
  Object.freeze({
    type: 'mrkaktuz',
    label: 'mrkaktuz/outages-data',
    url: `${MRKAKTUZ_BASE}/${file}.json`,
  });

/** @returns {RegionSource} */
const energyKs = (slug) =>
  Object.freeze({
    type: 'energy-ks',
    label: 'energy.ks.ua',
    url: `${ENERGY_KS_BASE}/${slug}/`,
  });

/** @returns {RegionSource} */
const kolybude = (slug) =>
  Object.freeze({
    type: 'kolybude',
    label: 'kolybude.com',
    url: `${KOLYBUDE_BASE}/${slug}`,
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
  region(
    'kyiv',
    'Київ',
    [outageDataUa('kyiv'), mrkaktuz('dtek-kem'), energyKs('kyiv'), kolybude('kyiv')],
    singleSubqueues(60),
  ),
  region('kirovohradska-oblast', 'Кіровоградська область', [
    energyKs('kirovohrad_obl'),
    kolybude('kropyvnytskyi'),
  ]),
  region('kharkivska-oblast', 'Харківська область', [
    oeOutageData('Kharkivoblenerho'),
    energyKs('kharkiv_obl'),
    kolybude('kharkiv'),
  ]),
  region('cherkaska-oblast', 'Черкаська область', [
    oeOutageData('Cherkasyoblenergo'),
    energyKs('cherkasy_obl'),
    kolybude('cherkasy'),
  ]),
  region('volynska-oblast', 'Волинська область', [energyKs('volyn_obl'), kolybude('lutsk')]),
  region('sumska-oblast', 'Сумська область', [energyKs('sumy_obl'), kolybude('sumy')]),
  region('mykolaivska-oblast', 'Миколаївська область', [
    mrkaktuz('mykolaiv'),
    energyKs('mykolaiv_obl'),
    kolybude('mykolaiv'),
  ]),
  // Kherson Oblast currently has no public GPV schedule source; skipped without failing workflow.
  region('khersonska-oblast', 'Херсонська область', []),
  region('chernivetska-oblast', 'Чернівецька область', [energyKs('chernivtsi_obl'), kolybude('chernivtsi')]),
  region('kyivska-oblast', 'Київська область', [
    outageDataUa('kyiv-region'),
    mrkaktuz('dtek-krem'),
    energyKs('kyiv_obl'),
    kolybude('kyiv-oblast'),
  ]),
  region('vinnytska-oblast', 'Вінницька область', [
    voeVinnytsia(),
    energyKs('vinnytsia_obl'),
    kolybude('vinnytsia'),
  ]),
  region(
    'dnipropetrovska-oblast',
    'Дніпропетровська область',
    [outageDataUa('dnipro'), mrkaktuz('dtek-dnem'), energyKs('dnipro'), kolybude('dnipro')],
    singleSubqueues(18),
  ),
  region('zhytomyrska-oblast', 'Житомирська область', [
    oeOutageData('Zhytomyroblenergo'),
    mrkaktuz('ztoe'),
    energyKs('zhytomyr_obl'),
    kolybude('zhytomyr'),
  ]),
  region('zakarpatska-oblast', 'Закарпатська область', [
    oeOutageData('Zakarpattiaoblenerho'),
    energyKs('zakarpattia_obl'),
    kolybude('uzhhorod'),
  ]),
  region('zaporizka-oblast', 'Запорізька область', [
    oeOutageData('Zaporizhzhiaoblenergo'),
    energyKs('zaporizhzhia_obl'),
    kolybude('zaporizhzhia'),
  ]),
  region('ivano-frankivska-oblast', 'Івано-Франківська область', [
    oeOutageData('Prykarpattiaoblenerho'),
    energyKs('ivano_frankivsk_obl'),
    kolybude('ivano-frankivsk'),
  ]),
  region('lvivska-oblast', 'Львівська область', [
    oeOutageData('Lvivoblenerho'),
    energyKs('lviv_obl'),
    kolybude('lviv'),
  ]),
  region('odeska-oblast', 'Одеська область', [
    outageDataUa('odesa'),
    mrkaktuz('dtek-oem'),
    energyKs('odesa'),
    kolybude('odesa'),
  ]),
  region('poltavska-oblast', 'Полтавська область', [
    outageDataUa('poltava'),
    oeOutageData('Poltavaoblenergo'),
    energyKs('poltava_obl'),
    kolybude('poltava'),
  ]),
  region('rivnenska-oblast', 'Рівненська область', [
    oeOutageData('Rivneoblenergo'),
    energyKs('rivne_obl'),
    kolybude('rivne'),
  ]),
  region('ternopilska-oblast', 'Тернопільська область', [
    oeOutageData('Ternopiloblenerho'),
    energyKs('ternopil_obl'),
    kolybude('ternopil'),
  ]),
  region('khmelnytska-oblast', 'Хмельницька область', [
    oeOutageData('Khmelnytskoblenerho'),
    energyKs('khmelnytskyi_obl'),
    kolybude('khmelnytskyi'),
  ]),
  region('chernihivska-oblast', 'Чернігівська область', [
    oeOutageData('Chernihivoblenergo'),
    energyKs('chernigiv_obl'),
    kolybude('chernihiv'),
  ]),
];

/** @type {Readonly<Record<string, Region>>} */
export const REGIONS = Object.freeze(Object.fromEntries(list.map((r) => [r.key, Object.freeze(r)])));

/** Network behaviour */
export const HTTP = Object.freeze({
  timeoutMs: 12_000,
  retries: 2,
  baseDelayMs: 1_000,
  maxRetryAfterMs: 30_000,
  circuitBreakerThreshold: 2,
  maxBytes: 5 * 1024 * 1024,
  /** Polite gap between requests to HTML sites (ms) */
  htmlRequestGapMs: 1_200,
  /** Short gap between GitHub raw CDN requests (ms) */
  requestGapMs: 150,
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
});
