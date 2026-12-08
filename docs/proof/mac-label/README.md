# Which Mac a vendor card's reading came from (PR #323, w6)

Scope: fixture-only render proof in headless Chrome. No live hub, ClickHouse, config or launchd access.

State: the M4's vendor transfer is 40 min old and the M1's own cache was read a minute ago. Codex's M1 account is
confirmed as the M4's. Grok Build's is not confirmed, so its readings are recorded under the separate `cursor-m1` series.

- Before: main `1a3747c` browser files (`U2_BASE`), fed what main's server sends for this state: the stale M4 transfer only.
  Both cards say no reading since 00:20.
- After: the branch's `vendorCollector` builds the visible snapshot from the same two readings. Codex shows the M1 reading
  with "Read on the M1 while the M4 is not reporting." Grok Build shows the M1 reading with "Read on the M1. Its account
  is not matched to the M4's, so the chart shows the M1's own readings."

Scene: `Usage limits cards: a stale M4 transfer with a fresh M1 cache names the Mac` in `tests/dashboard/tools-render.test.ts`.
Both runs pin `IDENTITY_CLOCK` to the same hour. The chart history in the after captures is the render fixture's synthetic
series, not real readings. Images are padded with black to the taller capture so the diffs line up; diffs come from
`magick compare -metric AE` with no fuzz and with `-fuzz 2%`.

Before/after pixel counts (AE, 0% / 2%): 1440 Codex 38931 / 38922, 1440 Grok Build 26608 / 26596,
390 Codex 16644 / 16635, 390 Grok Build 13358 / 13346.
