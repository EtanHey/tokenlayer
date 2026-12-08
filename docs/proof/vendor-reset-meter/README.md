# Vendor reset meter proof (historical w8 captures)

Scope: fixture-only dashboard proof. No live hub, ClickHouse, config or launchd access.

A Codex 5-hour window whose last reset passed, and a Grok Build allowance whose 30-day reset passed, show 100% left with an explicit inferred label. The next reset uses each window's exact reported length. A stale sibling whose reset has not passed stays unavailable. An unknown length gives no invented next reset.

The render fixture is the existing `Usage limits cards: a window past its reset and a reading not current` scene in `tests/dashboard/tools-render.test.ts`. The actual baseline browser source is commit 2f08a6af0d5ffb2d0ac0a1c42350d51450eedcd5; the before run uses `U2_BASE` to serve those unmodified assets. Both runs pin the same relative hourly fixture clock with `IDENTITY_CLOCK`. Before captures are written before the new assertion fails. After captures must pass the new assertion. Labels are synthetic/masked.

## Design choices

| Before | After | Why |
| --- | --- | --- |
| Passed reset says No reading | Existing large figure and bar show 100% left, with inferred wording | frontend-design: keep the established quota-card typography and make the basis readable in the existing caption |
| Breakdown uses the old reset | Breakdown uses the meter's rolled reset and inferred wording | emil-design-eng: the small details agree across tile and disclosure; no animation is needed for a clock-based correction |

The w8 captures predate the review fixes in `../vendor-reset-review/README.md`. Current code removes the remaining unreachable reset-since branches and redundant captions; these older images are retained as historical proof.

## Differential contract

The original 720 iterations coupled their input dimensions; review found that the independent coverage claim was overstated. The review-fix suite uses independent seeded draws and reports distinct complete inputs and semantic tuples. Dashboard meter calls claudeReading, so that pair is a shared-implementation adapter contract, not an independent differential. Vendor window interpretation is the independent implementation on their common weekly current-measured and inferred domains. Recovery selection is checked against an independent expected choice; the vendor adapter receives that selected upstream reading (it has no recovery input). The stale-measurement disagreement is rowed for lead policy review: stale measured vendor values are hidden, while Claude retains a marked stale value. Inferred values agree even when the prior measurement is stale. Summary totals exclude disabled and unknown accounts. Reset properties cover exact boundaries and many elapsed windows, including a 43,199-minute cycle.

Other surfaces discovered during the audit need separate follow-up: browser Claude poolHeadline still counts disabled weekly accounts; vendor menu-bar usageSummary still returns null for expired windows. Those disagreements and the measured-stale display policy are not claimed fixed here. Live proof and cross-vendor review belong to the lead.
