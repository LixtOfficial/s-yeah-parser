# dtek-kyiv-parser

Hybrid parser of power-outage schedules for Kyiv and oblasts of Ukraine. Writes one normalized JSON file per region to `output/`.

## Data sources (3–5 independent layers per region, zero single points of failure)

Every active region uses pure GitHub CDN JSON feeds first and falls back automatically across multiple independent sources:

- **All 22 active regions (primary JSON):** [`uapowerguardkit/outage-data-ua`](https://github.com/uapowerguardkit/outage-data-ua) (plus [`vn-progr/gpv-voe-vinnytsia`](https://github.com/vn-progr/gpv-voe-vinnytsia) as primary for Vinnytsia).
- **Secondary JSON feeds:**
  - [`oldevnet/eos_ua`](https://github.com/oldevnet/eos_ua) for Volyn, Sumy, Kirovohrad, Chernivtsi, Mykolaiv, and Vinnytsia.
  - [`yaroslav2901/OE_OUTAGE_DATA`](https://github.com/yaroslav2901/OE_OUTAGE_DATA) for Cherkasy, Chernihiv, Kharkiv, Khmelnytskyi, Lviv, Ivano-Frankivsk, Poltava, Rivne, Ternopil, Zakarpattia, Zaporizhzhia, and Zhytomyr.
- **Aggregator & independent open fallback (all 22 active regions):** [`kolybude.com`](https://kolybude.com) → [`Svitlobot-official/timetables`](https://github.com/Svitlobot-official/timetables) (open data by [Світлобот](https://svitlobot.in.ua), CC BY 4.0).
- **Khersonska oblast:** skipped gracefully without failing the run (no public GPV schedule source).

## Usage

```bash
npm ci
npm run parse                          # all regions
node src/index.js kyiv sumska-oblast   # selected regions
npm run check                          # lint + format check + tests
```

Requires Node.js >= 20. Exit code is `1` if any active region fails across all configured sources.

## Output format

```jsonc
{
  "regionId": "kyiv",
  "lastUpdated": "2026-10-09T15:52:00.000Z", // source update time, ISO UTC
  "fact": {
    "today": 1791493200, // unix ts of 00:00 Kyiv time
    "update": "09.10.2026 18:52",
    "data": {
      "1791493200": { "GPV1.1": { "1": "no", "2": "first", "...": "...", "24": "yes" } },
      "1791579600": { "...": "tomorrow, only if published" },
    },
  },
}
```

Hour slot `"1"` is 00:00–01:00 … `"24"` is 23:00–24:00. Values: `yes` (power on), `no` (off), `first` (off first 30 min), `second` (off last 30 min).

## Safety guarantees

- Nothing is guessed: a missing queue, a gap/overlap in intervals, a changed layout, or stale date fails that source and triggers the next fallback; if all sources fail, **the previous output file is kept**.
- If today's schedule is not published yet, emergency outages (ГАВ/ЕАВ) are active, or a region has no public GPV source, the region is skipped without failing the workflow.
- Midnight rollover resilience: handles cached yesterday headings right after 00:00 Kyiv and retries once if midnight passes mid-fetch.
- Tomorrow's data is optional and never blocks today's.
- HTTP: timeout, retries with backoff (network/short-429/5xx), fail-fast on `403` and long `Retry-After` rate-limit bans, per-origin circuit breaker (skips blocked/dead hosts in 0ms for remaining regions), 5 MB cap, origin allowlist, bounded concurrency with serialized per-origin HTML pacing.
- Kyiv time handled with `Intl` (correct DST); output is written atomically and only when it changed.

## Layout

| File              | Role                                                          |
| ----------------- | ------------------------------------------------------------- |
| `src/config.js`   | Regions, expected queues, ordered source chains, HTTP         |
| `src/parser.js`   | Pure JSON & HTML parsers (`fact-json`, `kolybude`, Svitlobot) |
| `src/slots.js`    | Strict intervals → hourly slots                               |
| `src/schedule.js` | Per-region fallback orchestration and circuit breaker         |
| `src/http.js`     | Hardened fetch (`fetchHtml`, `fetchJson`)                     |
| `src/time.js`     | Kyiv timezone helpers                                         |
| `src/store.js`    | Atomic JSON writer                                            |
