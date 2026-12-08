# Account reset gain: same forecast as the card

Before: origin/main 2f08a6a, with only the new fixture/test changes.
After: this PR's overview.js. Fixed capture clock 1796688000000, TZ=UTC,
masked Account A/B. Actual page scripts, fixture services only, no live hub.

The fixture has Account B at 100% left, idle behind A in fill-first order. Its
usual-week line reaches 40% left at its reset. W5_INFERRED additionally marks B
full inferred from its past reset. Both scenes use the identical demand/forecast.

Before/after, Recent pace correctly reports +69% (31% left before reset): #314
already fixed that case. Usual week before reports +0% while its line reaches
40% left; after reports +60%, derived from that line. No available line (including
rough fallback) means gain unknown, not a claimed zero. A genuinely flat known
line can still correctly say +0%.

Capture the existing spillover render tests (both 1440 and 390 widths):

```
TZ=UTC IDENTITY_CLOCK=1796688000000 D2_SHOTS=<folder> \
  bun test tests/dashboard/tools-render.test.ts -t 'fill-first forecast spillover fixture'
```

Set W5_BASE=1 for before (only the expected usual gain changes), and W5_INFERRED=1
for the inferred scene. Both views are captured for the idle account; extra pool captures are retained privately.
No layout, controls or motion changed. These images do not prove installed hub
behavior. Review round 1 below also fixes the pool's Usual week reset stat.

Independent Recent pace also derives gains from its drawn line. Inferred starts
or unknown pace without a routed line abstain explicitly instead of using the
server's at-today-level fallback.

Final evidence: all 16 account images (2 states x 2 views x 2 widths x
before/after) inspected. Base focused 2 pass / 4 fail; initial fixed focused
33 pass / 0 fail. Full UTC cleanup suite 2304 pass / 284 skip / 2 fail caught
the inherited unknown subtitle; after correcting it, 63 focused tests and both
2-test render runs passed, and typecheck passed. Full suite was run once per
brief; current-head hosted full proof remains pending. Private receipts retain
the full adverse output and superseded captures. No CodeRabbit CLI installed.

Review round 1 fixes chart-window-independent reset stats, known used-up-account
gains without pace, and pooled Usual-week gains. See [round1](round1/README.md)
for fail-first receipts and capture reproduction. The earlier full-suite adverse
receipt above is retained as historical evidence, not regraded.
