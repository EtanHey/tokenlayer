# Pool routing fixture proof

Masked fixtures, real page/HTTP handler, headless Chrome Beta, dark theme.
Base: `4efb115d96987d9d3a1479b65213e32d88e79005`. After: source SHA256 pins in [manifest](manifest.json).
The final PR commit contains those exact source bytes. Fixtures use the same pinned clock in both captures.
No live hub or deployed routing proof. Usual week is an unchanged independent-account control; it does not include spillover.

Diffs pad the shorter image with black to match heights, then use ImageMagick `compare -metric AE` at 0% and 5% fuzz.
Round 1 fixes refresh all eight after captures at the same clock. Each refreshed capture was opened full-size; all 16 regenerated base-to-after diffs were inspected in contact sheets. Original base captures remain unchanged. Selector ranks now come from the server; the idle account keeps its own measured pace, with pool demand in the sub-line. Usual week stays independent (+0% for Account B).

| Width | View | Account | Before | After | Diff 0% | Diff 5% |
|---|---|---|---|---|---|---|
| 1440 | pace | pool | [before](before-fill-first-pace-pool-1440.png) | [after](after-fill-first-pace-pool-1440.png) | [diff](diff0-fill-first-pace-pool-1440.png) | [diff](diff5-fill-first-pace-pool-1440.png) |
| 1440 | pace | idle | [before](before-fill-first-pace-idle-1440.png) | [after](after-fill-first-pace-idle-1440.png) | [diff](diff0-fill-first-pace-idle-1440.png) | [diff](diff5-fill-first-pace-idle-1440.png) |
| 1440 | usual | pool | [before](before-fill-first-usual-pool-1440.png) | [after](after-fill-first-usual-pool-1440.png) | [diff](diff0-fill-first-usual-pool-1440.png) | [diff](diff5-fill-first-usual-pool-1440.png) |
| 1440 | usual | idle | [before](before-fill-first-usual-idle-1440.png) | [after](after-fill-first-usual-idle-1440.png) | [diff](diff0-fill-first-usual-idle-1440.png) | [diff](diff5-fill-first-usual-idle-1440.png) |
| 390 | pace | pool | [before](before-fill-first-pace-pool-390.png) | [after](after-fill-first-pace-pool-390.png) | [diff](diff0-fill-first-pace-pool-390.png) | [diff](diff5-fill-first-pace-pool-390.png) |
| 390 | pace | idle | [before](before-fill-first-pace-idle-390.png) | [after](after-fill-first-pace-idle-390.png) | [diff](diff0-fill-first-pace-idle-390.png) | [diff](diff5-fill-first-pace-idle-390.png) |
| 390 | usual | pool | [before](before-fill-first-usual-pool-390.png) | [after](after-fill-first-usual-pool-390.png) | [diff](diff0-fill-first-usual-pool-390.png) | [diff](diff5-fill-first-usual-pool-390.png) |
| 390 | usual | idle | [before](before-fill-first-usual-idle-390.png) | [after](after-fill-first-usual-idle-390.png) | [diff](diff0-fill-first-usual-idle-390.png) | [diff](diff5-fill-first-usual-idle-390.png) |
