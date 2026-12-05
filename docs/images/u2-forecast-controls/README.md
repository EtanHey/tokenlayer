# U2 forecast controls (#309) visual proof

- `before-*.png`: main b866396, captured by the new Chrome render test in a b866396 worktree (render fixture, synthetic accounts "a" and "b", headless Chrome). Committed in 428650d.
- `after-*.png` and `after-*-switch.gif`: branch at f039f8d (round 1 repair), same test, fixture and widths. Later heads change the picker only through server-side `pace()` repairs and merges from main.
- `diff-*.png`, `diff-r1-*.png`: the original diffs from the capture session (method not recorded); kept for history.
- `diff0-<state>-<width>.png` / `diff2-<state>-<width>.png` (added for the final PR evidence): `magick compare -metric AE` at 0% and with `-fuzz 2%`. When heights differ (390 Usual week: 811 vs 719 px), both images are first padded top-left to a shared canvas with srgb(8,8,8).

| state, width | canvas | changed px at 0% | changed px at 2% |
|---|---|---|---|
| usual 1440 | 1440x433 | 2,803 (0.45%) | 1,452 (0.23%) |
| usual 390 | 390x811 | 16,083 (5.08%) | 15,957 (5.04%) |
| pace 1440 | 1440x433 | 1,341 (0.22%) | 1,307 (0.21%) |
| pace 390 | 390x750 | 940 (0.32%) | 817 (0.28%) |
