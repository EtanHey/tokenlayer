# Dashboard data API

Both endpoints require the existing Tailscale login allowlist and return `Cache-Control: no-store`.
They perform reads only. No page, CSS or rendering changes are included.

`GET /api/overview?window=3h` accepts `1h`, `3h` and `6h` (default `3h`); other windows return 400.
Its response contains:

- `as_of`, `window`, `limits`: reference clock, linear burn window and freshness thresholds.
- `accounts[]`: short label, hashed credential, status, routing role, effective model catalog,
  `read_at`, `stale`, and `weekly`/`fable` meters (`pct`, `reset_at`, `observed_at`, `state`, `words`).
- `routing`: saved mode, spill setting and applied state. Effective catalogs in each account are the
  models actually available; a saved role alone does not establish successful routing.
- `burn[]`: each account's weekly/Fable `per_hour` in percentage points, `empty_at`, `outlook`,
  `run_out` (timestamp, `"not before reset"`, or null), and `next_reset` (`at`, `pct`, `projected`).
  Reset gain is percentage points restored when the meter resets to zero. With no measured pace,
  gain uses the recorded utilization and `projected: false`; unknown utilization gives null.
- `history[]`: hour-end weekly readings over eight days, grouped by quota reset so changes within
  an hour survive. Rows carry credential, label, hour, read time, percentage, reset time and
  `reset_point`. Gaps remain gaps; no readings are invented.
- `agents`: per-Mac current, hourly and daily distinct session counts, 168 hourly buckets,
  heartbeat age and freshness. A session is running if it emitted an event in the last five minutes.
- `spend`: current ISO week, Monday midnight in Asia/Jerusalem through now (DST aware),
  token totals and project rows. A project is the full request-time cwd, falling back to the
  event's project field. ASOF uses session ID and exact event time across retained context.
  Missing context remains `(session not shipped)`; no session ID remains `(no session id)`.
  Later folder changes never move earlier requests. Simultaneous context events use ingestion
  time, byte offset and content hash as a deterministic tie break.

Quota readings become stale after ten minutes; heartbeat data after three minutes; spend after
fifteen minutes without a request. Each threshold is returned in `limits`. A passed reset without
new quota metadata gives null utilization and an explicit `reset-since` state. Burn restarts on
reset changes or utilization decreases, requires a 15-minute span, and uses the first-to-last
linear method from `src/usage/projection.ts`. These are estimates of hub-visible traffic.
A missing or failed dependency returns 503, never a successful empty aggregate.

`GET /api/agents` returns `{as_of, macs:[{mac, running_now, last_hour, heartbeat_age_s}]}` for m1
and m4. Missing heartbeats have null age. This poll omits the seven-day hourly query and hub reads.

## Verification

`bun test tests/dashboard/overview.test.ts tests/dashboard/overview-api.test.ts
 tests/integration/dashboard-overview.it.test.ts` exercises the pure derivations, authorization,
response contracts, request-time attribution and a real throwaway ClickHouse when available.
CI supplies ClickHouse and runs the integration suite. The integration test prints QueryFinish
`read_rows` and latency for every query plus complete endpoint latency, and enforces under one second
against 100k requests and one million session events. This synthetic scale is not installed/live proof.

Local arm64 throwaway ClickHouse verification (26.12 development build): all five integration tests
passed; complete endpoint 157.7 ms. QueryFinish receipts on the synthetic dataset:

| Query | read_rows | duration_ms |
| --- | ---: | ---: |
| agents hourly | 1000009 | 21 |
| agents now/hour/day | 220711 | 16 |
| clock | 1 | 1 |
| heartbeat | 1 | 8 |
| quota history | 100007 | 21 |
| quota pace (3h) | 18085 | 19 |
| request-time spend | 1068952 | 162 |

The same X → Y → X test was run with last-folder `argMax` attribution: RED (X expected 100,
received undefined). Restoring ASOF: GREEN (X=109, Y=200 after the return to X). CI reruns with
its pinned ClickHouse version. M1 hardware latency and installed-dashboard acceptance remain unverified.
