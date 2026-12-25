# tokenlayer lead instructions

For top-level lead threads only; the launch prompt names this file. Workers get `AGENTS.md`, not this.
Shared rules live in the skills: `/agent-routing` (who builds, who reviews), `/pr-loop` (branch to merge), `/large-plan` (plans, briefs, collabs).

## What runs where

- There is one live ClickHouse, on the M1, for both Macs. Each Mac's `ship` sends its session logs there. A schema or data change is live for both at once.
- `scripts/deploy/jobs.ts` is the list of launchd jobs and their Macs. Check it before you say where something runs:
  - **M1:** clickhouse, drain (one row per hub request), dashboard, fable (hub account switching), usage-daily (daily totals), agy-quota, hubupdate, ratchet-live; optional: forecast, modelcheck, steer (read-only).
  - **M4:** usage (writes `usage.json`); optional: the hub watchdog.
  - **Both:** ship, jev; optional: wake (continues threads the hub's refusal stopped).
- Most jobs run the pinned release `~/.config/tokenlayer/app/current`, so a merge or a pull changes no running job. jev, usage and the watchdog run bundles in `~/.config/tokenlayer/bin`; ratchet-live runs its own snapshot (`docs/pinned-installs.md`).

## Install after merges

One install per batch of PRs, from the M1, with `scripts/after-merge-install.ts`. Order, checks and rollback: `docs/after-merge-install.md`.

1. Turn the T3 project setting `autoPull` off on both Macs' tokenlayer projects. The installer stops unless both root checkouts are exactly at its commit.
2. Rehearse: the same command without `--apply` reads and prints, and changes nothing.
3. Apply through the M1's heavy line: `heavy-run --lane tokenlayer-install -- bun scripts/after-merge-install.ts --commit <sha> --apply`. It needs at least 40 GiB free on the M1.
4. If it stops, fix the cause and rerun: finished steps are skipped. Its printed rollback is the way back.
5. Turn `autoPull` on again on both.

Never restart an installed job by hand: the installer restarts what needs it and checks it, and a bare `bootout` can cut off a drain pass. One exception: after a template change to ship, drain, fable or dashboard, drift stops the run until you install that job with `setup.sh` (commands: `docs/pinned-installs.md`). ClickHouse restarts only in an approved window (`--clickhouse-window`).

## Rebuild `session_events`

`bun run schema:repartition` moves a monthly table to daily parts. Its runbook, with the way back, is `docs/telemetry.md` § Session text retention. Announce the window and run `--dry-run` first: it shows which expired rows would go for good. No ClickHouse restart meanwhile: the stop on the old table's merges does not survive one. Compare row counts and daily totals before and after.

## Data nobody touches

- `~/.local/share/tokenlayer/november-2026/` on the M4 holds the archives of November 2026, one copy each. Nobody cleans it.
- Deleting stored data is the owner's decision, each time: tables, backups and archives too.

## Ratchet rows

The row guard refuses a changed `growth` in either direction without the `ratchet-change` label and its exact line in the PR body (`docs/ratchet.md`). After a PR that tightens a row, open branches fail `ci` until main is merged into them. Merge such a PR last.

## Secrets and UI

- Never print, log, commit or paste access keys, the management key, OAuth files or ClickHouse passwords (`AGENTS.md`). In tests and examples use `someone@example.com`.
- A change under `src/dashboard/` needs both design skills at session start and a `## Design skills` section in the PR (`AGENTS.md`). Put that in the worker's brief.

## Live checks after an install

- **Both shippers write:** on the M1, in `~/.config/tokenlayer/ratchet-live`, run `bun ratchet/live.ts ship_heartbeat_age_s_m1`, then the same with `_m4`. Each prints seconds; up to 900 is good. `skip` means the M4 is asleep, away or just woke, so it proves nothing.
- **No drift:** `scripts/deploy/setup.sh drift` on each Mac exits 0. On the M1 a `DRIFT clickhouse` alone may wait for its window.
- **Live rows green:** `~/.config/tokenlayer/ratchet-live-state.json` on the M1 has no `fail`, and its `updated_at` is later than the install. The job runs every 15 minutes. Its `ship_heartbeat_failing_*` rows catch a shipper that still beats while every pass fails.
