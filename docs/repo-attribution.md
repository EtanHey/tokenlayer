# Session repo attribution

`src/lib/repo.ts` shares lexical cwd rules between shipper `projectFromCwd`,
archaeology `repoHint`, and generated ClickHouse functions. No filesystem lookup is used. `~/Gits/<repo>/…` (including historical `Desktop/Gits`) and T3 worktrees
resolve to their enclosing repo on either Mac. Historical superpowers/rig hints remain supported. Unknown cwd strings, including external lab directories, are
`(other)`; existing archaeology Git evidence remains separate.
T3 worktrees come in two layouts: `~/.t3/worktrees/<repo>/<worktree>` and the newer `~/.t3/worktrees/Gits/<worktree>/<repo>`.
A bare `Gits/<worktree>` names no repo and is `(other)`. So is a slug in the newer layout: those days are already
stored under `(other)`, and only days stored under `Gits` can move without being counted twice.
Every recognized cwd shape drops one trailing `.noindex` suffix from the repo
segment, case-insensitively, while preserving the rest of the name. For example,
`~/Gits/VoiceLayer-Lab.noindex/2026-10-30/exploration/code` resolves to `VoiceLayer-Lab`.
Only streams with **no recorded cwd on any line** use Claude project slugs.
The single `KNOWN_REPOS` list matches case-insensitively, longest complete name
first; unknown slugs are `(other)`. Encoding is lossy, so known-name collisions
remain possible. Recorded unknown cwd takes precedence. Context `cwd_basename`
retains the raw cwd basename or raw fallback slug for debugging.
Run `bun run schema:apply` with existing deployment configuration to update the
functions and context view; `scripts/after-merge-install.ts` does the same in its schema step. The view corrects all
existing rows at query time; physical archive columns/raw bytes stay unchanged. No backfill is needed for it.

`usage_daily` stores the project, so a rule change reaches it through the rollup:

- The rollup's SQL contains the rule itself and calls no live function, so the rule and the guard in
  `src/usage-daily/plan.ts` always come from one release.
- Releases before the newer layout was known call `tokenlayer_repo`. That function stays on the server unchanged; the
  view uses `tokenlayer_repo_v2`. Do not redefine the old one: those rollups would count moved tokens twice.
- Days stored under `Gits` move to their real repos when the rollup next covers them. The scheduled run covers seven
  days. For older days run `bin/tokenlayer rollup-daily --days <N> --machine <m1|m4>` while the day is at most 28 days old;
  `--dry-run` writes nothing.
- After that move, an older release's rollup would store the same tokens under `Gits` again, and the newer one then
  holds that day instead of repairing it. Before pinning a release from before this change, stop
  `com.tokenlayer.usage-daily` and leave it stopped until the newer release is back
  ([how](pinned-installs.md#roll-back)). The rollback that the installer prints does this.

The daily view keeps `day, repo, model, harness, machine, sessions`. This PR does
not deploy to M1. Synthetic integrations check exact rows and archive preservation.
