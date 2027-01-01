# tokenlayer

tokenlayer is a set of small background services around a self-hosted
[CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) hub on Etan's M1 Pro.
The hub handles model requests from coding tools on several Macs.
tokenlayer records requests, session logs, and account usage in one place.

## What it does

- `src/fable` gives priority on the hub to the Claude account whose weekly limit
  resets soonest. `src/steer` only reads and ranks ([steering](docs/steer.md)).
- `src/drain` saves a row per proxied request in ClickHouse `proxy_usage`, with the
  model, token counts, cache reads and writes, account hash, latency, and auth type
  (subscription or API key).
- `src/ship` uploads Claude Code, Codex, T3 Code, Antigravity, Cursor, and Kiro session logs from
  each Mac into ClickHouse `session_events`.
- `src/usage` writes each Claude account's 5-hour and weekly usage to
  `~/.config/tokenlayer/usage.json` for other tools to read.
- `src/hubupdate` runs every 30 minutes and, when it is enabled and the hub is idle, upgrades
  and restarts the hub. `hubupdate check` never does: it writes a state file, and with `--refresh`
  runs `brew update`. See [hub updates](src/hubupdate/README.md).

Usage tracking is telemetry only. It never blocks, slows, or pauses an agent.

## Is there a UI?

Yes: a dashboard on the M1 Pro, inside the tailnet ([its data API](docs/dashboard-data.md)).
You can also read the data with SQL. The `tokenlayer.v_sessions_daily` view counts
sessions per day, repo, and model. [Telemetry docs](docs/telemetry.md) explain the
tables and how to run queries from a Mac.

## Example query

Sessions per day by repo and model:

```sql
SELECT day, repo, model, sum(sessions) AS sessions
FROM tokenlayer.v_sessions_daily
WHERE day >= today()-30
GROUP BY day, repo, model
ORDER BY day DESC, sessions DESC
```

Example output with made-up numbers, repos, and models:

```text
day         repo          model            sessions
2026-10-31  example-app   example-model-a   12
2026-10-31  example-tool  example-model-b   4
```

Days are UTC. A session that uses several models counts once under each model.

## Measure the cost of reading images

```sh
TOKENLAYER_ENV_FILES=~/.config/tokenlayer/ship.env:~/.config/tokenlayer/clickhouse.env \
  ./bin/tokenlayer read-cost --model claude-sonnet-5-5 --session SESSION_ID:6
```

The command reports the model's observed auth route as JSON. The route window
defaults to 14 days and can be set with `--days`. Repeat `--session` to supply
the image count for each session. Per-image estimates require matching
requests for every supplied session. Dollar figures use API list prices.
The account-wide weekly meter cannot isolate one model's share, so both weekly
fields are null.

Connection settings follow session restore. A ClickHouse failure prints an
error object to stdout and exits with status 2.

## Restore a session

```sh
TOKENLAYER_ENV_FILES=~/.config/tokenlayer/ship.env:~/.config/tokenlayer/clickhouse.env \
  ./bin/tokenlayer session restore SESSION_ID
```

On the M4 only `ship.env` has the database address; without it the command asks the M4 itself.
Pick one of several copies or rewrites with `--machine`, `--path` and `--generation`.

This reads `~/.config/tokenlayer/clickhouse.env` (or `TOKENLAYER_ENV_FILES` / process env).
It discovers native ids and aliases. Giving both `--machine` and `--path` avoids scanning all files for the ID.
It pins the last archived offset and row count of one `(machine, path, generation)` and reads
`tokenlayer.session_events FINAL` in byte order. Appends after that point wait for the next restore.
Pages cover up to 4 MiB of starting offsets or 4,096 rows. Longer lines arrive in slices.
The 64 MiB result limit applies per query, including hex encoding, with no whole-file size cap.
The reader buffers a page or a larger line and preserves non-UTF-8 bytes. It checks each
source hash, byte length, LF terminator and contiguous source offset.
Missing sessions, multiple identities, gaps, overlaps, conflicts and unverifiable legacy rows fail.

When a source hash or length differs, the reader accepts a line only if it contains `[redacted]`,
passes another redaction pass unchanged and, for changed lengths, is valid JSON.
These lines are written as archived. Stdout and the receipt report the count (`redactedLines`)
and warn that the file is not byte-exact (`byteExact: false`). The archive cannot prove the
original content of these lines. Damage to a marked line that passes the same checks
also counts as a redaction. `sha256` and `bytes` describe the written file.

Each invocation creates a new private directory containing `session.jsonl` and `receipt.json`
(mode 600; directory 700). The default parent is `~/.local/share/tokenlayer/restores`.
Unredacted archive data stays in these files; stdout prints `file=`, SHA-256, counts and scope.
Destinations inside Git worktrees must be gitignored before writing. Existing restores are untouched.
The reader rechecks the pinned row count, verifies the file hash, renames `session.jsonl.partial`
to `session.jsonl` and writes the receipt last. SIGINT and SIGTERM clean up the interrupted restore.
A hard kill can leave a `.partial` file. Only use a bundle with its receipt.

The receipt certifies an **archived contiguous prefix**, with `sourceComplete: "unknown"`:
there is no source EOF manifest, LF-only blank lines were skipped by the shipper, and unterminated
source tails were never shipped. Internal missing bytes cause rejection; missing trailing bytes cannot
be detected. A full original-file comparison is needed to claim full-file exactness. This command
exports a snapshot; it does not install provider history, resume an agent, or modify T3/BrainLayer.

## How it runs

The deploy scripts put ClickHouse and the usage recorder (`src/drain`) on the M1 Pro, alongside
the hub. The writer of `usage.json` (`src/usage`) is a separate job on the M4.
Each Mac runs a session uploader that sends logs to that database.
The hub and database are reachable only through the tailnet, a private Tailscale
network shared by these Macs.

If one session file fails to upload in the long-running daemon, its retry deadline
is saved alongside the last acknowledged checkpoint. Retries wait 30 seconds, then double up to 30 minutes;
changes to the file do not bypass that wait. A successful pass clears its failure
record. After any successful insert, other insert-stage failures are released for retry;
file read, parse and metadata failures keep their deadlines. Invalid retry records
are discarded on load, and deadlines more than 30 minutes ahead are treated as due.
Failure logs include the next retry time, and active tick summaries include
`deferred=N`. An unreachable database still stops the pass and retries on the next tick.
One-shot history imports retry immediately; `shipOnce` only enables file backoff
when `ShipOptions.fileFailureBackoff` is explicitly true.

The LaunchAgent executables use these names for macOS Login Items:

- `tokenlayer session uploader` on each Mac.
- `tokenlayer database` on the M1 Pro.
- `tokenlayer usage recorder` on the M1 Pro.

## Setup

For a new Mac, follow the [first install](docs/deploy-d1.md) and use the
[hub config template](config/cliproxyapi.conf.template). A new commit on a running Mac
goes through the [after-merge install](docs/after-merge-install.md).
Details live in the [steering](docs/steer.md), [usage snapshot](docs/usage-json.md),
[archaeology](docs/archaeology.md), [Antigravity capture](docs/antigravity.md),
[Kiro capture and comparison](docs/kiro.md), and
[what the hub says when no account can serve](docs/hub-answers.md) docs.

## Test runner memory

The Linux `test` workflow puts checkouts and ClickHouse data on a 48 GiB
tmpfs so the tests can reserve up to 35 GiB of free space. A runner with
less than 48 GiB of RAM can still run the jobs. The mount uses memory as
files are written. The runner checks usage every 250 ms and fails the job
at 4 GiB used or below 128 MiB free. If the host runs out of memory sooner,
Linux may kill a process and the job fails. Each test process gets its own
audited directory under `/tmp`.

## Rules

- Claude subscriptions are used only by Claude Code.
- Never enable cloaking or fingerprint modes.
- Keep the hub tailnet-only. Use `tailscale serve`, never `tailscale funnel`.
- Keep secrets outside the repo, in `~/.config/tokenlayer/*.env` with mode 600.
