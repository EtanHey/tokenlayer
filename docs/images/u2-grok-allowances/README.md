# Grok Build allowances: one figure, every allowance named

Synthetic fixture only (no live reading, no quota used): T3 Code's Cursor reader sent `totalPercentUsed` and
`autoPercentUsed` with the same exact 59.60996749729144%, a 7-day cycle (`windowDurationMins` 10080, `kind` "monthly")
and the same reset, and no `apiPercentUsed`. That is the shape of the installed payload. Captured by the render test
"Grok Build shows one figure for a plan total that repeats its sole allowance" with `D2_SHOTS`; "before" is main 9c00372
with the same test added (it fails there), "after" is this branch.

## Closed

| | 1440 px | 390 px |
|---|---|---|
| Before | ![before 1440](before-closed-1440.png) | ![before 390](before-closed-390.png) |
| After | ![after 1440](after-closed-1440.png) | ![after 390](after-closed-390.png) |

## Allowances opened

Before has no breakdown, so its "open" capture is the same card.

| | 1440 px | 390 px |
|---|---|---|
| Before | ![before 1440](before-open-1440.png) | ![before 390](before-open-390.png) |
| After | ![after 1440](after-open-1440.png) | ![after 390](after-open-390.png) |

## Screenshot diffs (ImageMagick `compare -fuzz 2%`, red = changed)

| | 1440 px | 390 px |
|---|---|---|
| Closed | ![diff closed 1440](diff-closed-1440.png) | ![diff closed 390](diff-closed-390.png) |
| Open | ![diff open 1440](diff-open-1440.png) | ![diff open 390](diff-open-390.png) |
