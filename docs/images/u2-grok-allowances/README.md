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

## Screenshot diffs (red = changed)

Before and after have different heights, so each pair is first padded to a shared canvas (top-left, page background
`srgb(8,8,8)`) and then compared with ImageMagick: `magick compare -metric AE` for 0% and `-fuzz 2%` for 2%.
`diff-*.png` are the original 2% diffs from the first capture commit and are kept as they were.

| | 1440 px | 390 px |
|---|---|---|
| Closed, 0% | ![diff0 closed 1440](diff0-closed-1440.png) | ![diff0 closed 390](diff0-closed-390.png) |
| Closed, 2% | ![diff2 closed 1440](diff2-closed-1440.png) | ![diff2 closed 390](diff2-closed-390.png) |
| Open, 0% | ![diff0 open 1440](diff0-open-1440.png) | ![diff0 open 390](diff0-open-390.png) |
| Open, 2% | ![diff2 open 1440](diff2-open-1440.png) | ![diff2 open 390](diff2-open-390.png) |

## Disclosure recording

`disclosure-1440.gif`: the same synthetic fixture served at PR head b15a936 (render test helper, no Chrome run), recorded
in the T3 browser at 1440×900. Click opens the native disclosure, Enter closes it, Space opens it again; the summary
keeps focus key `allowances:cursor`. No motion is added: the panel appears and disappears instantly.
