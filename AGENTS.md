# AGENTS.md — tokenlayer

Sidecars for the CLIProxyAPI hub on the M1 Pro home server (`locals-macbook-pro`, user `happycampr`).
Plan: `~/Gits/orchestrator/docs.local/plans/2026-10-28-cliproxy-telemetry/PLAN.md`.

- `src/fable/` — the hub account switch, the only writer of per-credential `priority`: soonest weekly reset first.
- `src/steer/` — read-only: poll `GET /v8/management/credentials`, rank, report.
- `src/drain/` — drain `/v8/management/observability/usage/queue` into ClickHouse `proxy_usage`.
- `src/ship/` — tail Claude/Codex/T3 session JSONL on each Mac into ClickHouse `session_events`.

Rules:
- Run `bun run check:fast` before every push.
- Never print, log, commit or paste access keys, the management key, OAuth auth files, or ClickHouse passwords.
  Secrets live in 1Password and in `~/.config/tokenlayer/*.env` (mode 600) on the machine — never in this repo.
- Claude subscriptions are used only by Claude Code. Never enable CLIProxyAPI cloak/fingerprint modes.
- The hub is tailnet-only (`tailscale serve`), never `tailscale funnel`.
- Failing test first. Bun + TypeScript, `bun test`. Small PRs (XS/S), `/pr-loop`.
- UI work (`src/dashboard/`): invoke BOTH design skills, `frontend-design:frontend-design` and `emil-design-eng`, at session start, say so in your first message, and give the PR a `## Design skills` section saying where each shaped a choice. golems `scripts/ci/ui-skills-check.mjs`, run by `merge-preflight`, refuses a UI PR without it.
