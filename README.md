# dtek-kyiv-parser

Hybrid parser of power-outage schedules for Kyiv and oblasts of Ukraine. Writes one normalized JSON file per region to `output/`.

## Data sources (with automatic fallback)

- **DTEK & Poltava** (`kyiv`, `kyivska-oblast`, `dnipropetrovska-oblast`, `odeska-oblast`, `poltavska-oblast`): [`uapowerguardkit/outage-data-ua`](https://github.com/uapowerguardkit/outage-data-ua) JSON feed → fallback [`mrkaktuz/outages-data`](https://github.com/mrkaktuz/outages-data) / [`yaroslav2901/OE_OUTAGE_DATA`](https://github.com/yaroslav2901/OE_OUTAGE_DATA) JSON → fallback [`energy.ks.ua`](https://energy.ks.ua) → fallback [`kolybude.com`](https://kolybude.com).
- **12 oblasts** (`cherkaska`, `chernihivska`, `kharkivska`, `khmelnytska`, `lvivska`, `ivano-frankivska`, `rivnenska`, `ternopilska`, `zakarpatska`, `zaporizka`, `zhytomyrska`, `vinnytska`): [`yaroslav2901/OE_OUTAGE_DATA`](https://github.com/yaroslav2901/OE_OUTAGE_DATA) / [`vn-progr/gpv-voe-vinnytsia`](https://github.com/vn-progr/gpv-voe-vinnytsia) JSON feeds → fallback `energy.ks.ua` → fallback `kolybude.com` (plus `mrkaktuz` JSON for Zhytomyr).
- **Mykolaivska oblast**: [`mrkaktuz/outages-data`](https://github.com/mrkaktuz/outages-data) JSON feed → fallback `energy.ks.ua` → fallback `kolybude.com`.
- **Volynska, Sumska, Kirovohradska, Chernivetska oblasts**: `energy.ks.ua` → fallback `kolybude.com`.
- **Khersonska oblast**: skipped gracefully without failing the run (no public GPV schedule source).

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
- Midnight rollover resilience: handles cached `#sogodni`/`#zavtra` date lag right after 00:00 Kyiv, clips cross-midnight intervals cleanly across both days, and retries once if midnight passes mid-fetch.
- Tomorrow's data is optional and never blocks today's.
- HTTP: timeout, retries with backoff (network/short-429/5xx), fail-fast on long `Retry-After` rate-limit bans, per-origin circuit breaker (skips dead/rate-limited hosts in 0ms for remaining regions), 5 MB cap, origin allowlist, polite per-origin throttling.
- Kyiv time handled with `Intl` (correct DST); output is written atomically and only when it changed.

## Layout

| File              | Role                                                        |
| ----------------- | ----------------------------------------------------------- |
| `src/config.js`   | Regions, expected queues, ordered source chains, HTTP cfg   |
| `src/parser.js`   | Pure HTML & JSON parsers (`energy.ks.ua`, `kolybude`, JSON) |
| `src/slots.js`    | Strict intervals → hourly slots                             |
| `src/schedule.js` | Per-region fallback orchestration and validation            |
| `src/http.js`     | Hardened fetch (`fetchHtml`, `fetchJson`)                   |
| `src/time.js`     | Kyiv timezone helpers                                       |
| `src/store.js`    | Atomic JSON writer                                          |
