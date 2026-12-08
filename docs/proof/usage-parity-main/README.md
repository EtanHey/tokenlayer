# Usage routing parity after the main merge

Baseline: origin/main b8bc960e93f44c52aed021a7e063d400dac228d4, including #315, #318 and #321.
Candidate: this commit. One dispatcher remains in src/lib/pool-dispatch.ts;
HTTP and VM consumers assemble it with overviewSource. Main's resetRoutes,
reset gains beyond the chart edge, blocked-pool explanation and cooling notes survive.

The masked fixture and browser clock are both pinned to IDENTITY_CLOCK=1796688000000.
Before uses main's browser assets through U2_BASE; after uses candidate assets.
Every request is served by local fixture services. No live hub or installed proof.

Unknown serving pace plus an idle measured zero now shows Unknown for pool/first
exhaustion and recent pace, removes the invented +10% reset gain and dashed
prediction, and retains the recorded line. At desktop the shorter explanations
reduce the card height from 791 to 752 px. Phone stays 390 x 1191 px without overflow.
Cooling retains main's future exhaustion, +100% reset gain and named recovery time.
The disabled-weekly headline still counts disabled capacity; this existing discrepancy
is unchanged and is not regraded as fixed.

All 16 full-size frames and diff overlays were inspected. Diff 0% marks every unequal
RGB pixel. Diff tolerance marks a pixel when any channel differs by more than 13/255
(about 5%); pink is changed, grayscale is candidate context. Different-height captures
are aligned top-left on a white canvas. These are difference thresholds, not claims
of zero change. Cooldown desktop has tiny channel variation (892054 pixels at 0%,
zero at tolerance); phone is byte-for-byte pixel-equal. Unknown demand has intentional
changes at both widths; exact counts are in diff-counts.json.

Reproduce each command separately, with TMPDIR in this worktree:

```sh
TZ=UTC IDENTITY_CLOCK=1796688000000 U2_BASE=<main-assets-folder> D2_SHOTS=<before-folder> bun test tests/dashboard/tools-render.test.ts -t 'routing review cooldown and unknown serving pace'
TZ=UTC IDENTITY_CLOCK=1796688000000 D2_SHOTS=<after-folder> bun test tests/dashboard/tools-render.test.ts -t 'routing review cooldown and unknown serving pace'
```

The baseline folder contains git show main:src/dashboard/overview.js as base-overview.js
and main:src/dashboard/app.css as base-app.css. Existing main dispatcher remains inline
for the baseline only; the candidate is served through its real assembler.

## cooldown, 1440 px

| Before main | After head | Diff 0% | Diff tolerance |
| --- | --- | --- | --- |
| ![Before](cooldown-1440-before.png) | ![After](cooldown-1440-after.png) | ![0%](cooldown-1440-diff0.png) | ![5%](cooldown-1440-diff13.png) |

## cooldown, 390 px

| Before main | After head | Diff 0% | Diff tolerance |
| --- | --- | --- | --- |
| ![Before](cooldown-390-before.png) | ![After](cooldown-390-after.png) | ![0%](cooldown-390-diff0.png) | ![5%](cooldown-390-diff13.png) |

## unknown, 1440 px

| Before main | After head | Diff 0% | Diff tolerance |
| --- | --- | --- | --- |
| ![Before](unknown-1440-before.png) | ![After](unknown-1440-after.png) | ![0%](unknown-1440-diff0.png) | ![5%](unknown-1440-diff13.png) |

## unknown, 390 px

| Before main | After head | Diff 0% | Diff tolerance |
| --- | --- | --- | --- |
| ![Before](unknown-390-before.png) | ![After](unknown-390-after.png) | ![0%](unknown-390-diff0.png) | ![5%](unknown-390-diff13.png) |
