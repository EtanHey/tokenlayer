# Vendor reset meter proof

Scope: fixture-only dashboard proof. No live hub, ClickHouse, config or launchd access.

A Codex 5-hour window whose last reset passed, and a Grok Build allowance whose 30-day reset passed, show 100% left with an explicit inferred label. The next reset uses each window's exact reported length. A stale sibling whose reset has not passed stays unavailable. An unknown length gives no invented next reset.

The render fixture is the existing `Usage limits cards: a window past its reset and a reading not current` scene in `tests/dashboard/tools-render.test.ts`. The actual baseline browser source is commit 2f08a6af0d5ffb2d0ac0a1c42350d51450eedcd5; the before run uses `U2_BASE` to serve those unmodified assets. Both runs pin the same relative hourly fixture clock with `IDENTITY_CLOCK`. Before captures are written before the new assertion fails. After captures must pass the new assertion. Labels are synthetic/masked.

## Design choices

| Before | After | Why |
| --- | --- | --- |
| Passed reset says No reading | Existing large figure and bar show 100% left, with inferred wording | frontend-design: keep the established quota-card typography and make the basis readable in the existing caption |
| Breakdown uses the old reset | Breakdown uses the meter's rolled reset and inferred wording | emil-design-eng: the small details agree across tile and disclosure; no animation is needed for a clock-based correction |

Legacy `reset-since` display branches remain where an older server payload or explicit fixture can still supply them. Current TypeScript Meter/Outlook unions and their unreachable branches no longer claim that state is produced.

## Differential contract

720 deterministic seeded cases compare the dashboard Claude meter, writer claudeReading, and vendor window interpretation on their common weekly domain. Recovery selection is checked against an independent expected choice; the vendor adapter receives that selected upstream reading (it has no recovery input). The stale-measurement disagreement is rowed for lead policy review: stale measured vendor values are hidden, while Claude retains a marked stale value. Inferred values agree even when the prior measurement is stale. Summary totals exclude disabled and unknown accounts. Reset properties cover exact boundaries and many elapsed windows, including a 43,199-minute cycle.

Other surfaces discovered during the audit need separate follow-up: browser Claude poolHeadline still counts disabled weekly accounts; vendor menu-bar usageSummary still returns null for expired windows. Those disagreements and the measured-stale display policy are not claimed fixed here. Live proof and cross-vendor review belong to the lead.
