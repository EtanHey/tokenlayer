# Runtime sign-in reveal: synthetic browser proof

Base renderer: `cb02bcd398f0d3b1400d6f0d973ce3abfd90d5ea` (merged shared cards). Both arms use the same fixture clock, viewport and theme. The before arm serves that immutable Git object's original overview.js and app.css in the real fixture/API harness; no additional checkout or source clone was made. The after arm uses this commit's renderer. The newly added endpoint is never called by the before arm.

All identities are generated. Revealed values are replaced with “Sign-in shown (scrubbed)” immediately before capture. These are local real-Chrome fixture results; they do not prove installed native-account availability.

Four browser tests / 66 assertions passed: Enter, Space, Hide and Escape; button focus; default no request/plaintext; both Claude accounts; refresh and pool reset; Codex and Grok Build request selection; one unavailable Antigravity identity for its two pools; unavailable focus; late replies after switch/hide/refresh. At 390 px touch emulation, buttons are at least 44 px tall and the revealed line wraps without horizontal overflow. Desktop minimum is 30 px.

The GIFs each contain four real captured steps: hidden, reading (latched), revealed (scrubbed), hidden. They are a stepped interaction record, not a continuous timing recording. No new motion was introduced. The frame assertions force pending-response order with latches.

- [390 px keyboard steps](keyboard-reveal-390.gif) and [desktop keyboard steps](keyboard-reveal-1440.gif).
- [ImageMagick AE metrics](diff-metrics.json): each pair at 0% and 2% fuzz. Added identity rows intentionally move the lower content. Full-card dimensions grow with the row and wrapping.
- Full-suite local result: 2,061 passed, 271 skipped, 0 failed; typecheck passed. Real ClickHouse is unavailable on PATH; skipped is not passed. Source and bundled-source subprocess tests use temporary caches.

Reproduce with `bun test tests/dashboard/tools-render.test.ts --test-name-pattern Identity`. Set `IDENTITY_SHOTS` to an existing directory to capture. For before proof, populate ignored `docs.local/identity/base-overview.js` and `base-app.css` with `git show` of the pinned base, then set `IDENTITY_BASE=1`; its two missing-control assertions must fail. Pass the same millisecond `IDENTITY_CLOCK` to both runs.

## Comparisons

**Desktop 1440 px: hidden**

| Before | After | Diff 0% | Diff tolerance (2%) |
|---|---|---|---|
| ![before](before-1440.png) | ![after](after-1440.png) | ![diff 0%](diff-hidden-1440-0.png) | ![diff 2%](diff-hidden-1440-2.png) |

**Desktop 1440 px: loading**

| Before | After | Diff 0% | Diff tolerance (2%) |
|---|---|---|---|
| ![before](before-1440.png) | ![after](loading-1440.png) | ![diff 0%](diff-loading-1440-0.png) | ![diff 2%](diff-loading-1440-2.png) |

**Desktop 1440 px: revealed**

| Before | After | Diff 0% | Diff tolerance (2%) |
|---|---|---|---|
| ![before](before-1440.png) | ![after](revealed-1440.png) | ![diff 0%](diff-revealed-1440-0.png) | ![diff 2%](diff-revealed-1440-2.png) |

**Desktop 1440 px: unavailable**

| Before | After | Diff 0% | Diff tolerance (2%) |
|---|---|---|---|
| ![before](before-1440.png) | ![after](claude-unavailable-1440.png) | ![diff 0%](diff-unavailable-1440-0.png) | ![diff 2%](diff-unavailable-1440-2.png) |

**Desktop 1440 px: codex-hidden**

| Before | After | Diff 0% | Diff tolerance (2%) |
|---|---|---|---|
| ![before](before-codex-1440.png) | ![after](codex-hidden-1440.png) | ![diff 0%](diff-codex-hidden-1440-0.png) | ![diff 2%](diff-codex-hidden-1440-2.png) |

**Desktop 1440 px: codex-revealed**

| Before | After | Diff 0% | Diff tolerance (2%) |
|---|---|---|---|
| ![before](before-codex-1440.png) | ![after](codex-revealed-1440.png) | ![diff 0%](diff-codex-revealed-1440-0.png) | ![diff 2%](diff-codex-revealed-1440-2.png) |

**Desktop 1440 px: cursor-hidden**

| Before | After | Diff 0% | Diff tolerance (2%) |
|---|---|---|---|
| ![before](before-cursor-1440.png) | ![after](cursor-hidden-1440.png) | ![diff 0%](diff-cursor-hidden-1440-0.png) | ![diff 2%](diff-cursor-hidden-1440-2.png) |

**Desktop 1440 px: cursor-revealed**

| Before | After | Diff 0% | Diff tolerance (2%) |
|---|---|---|---|
| ![before](before-cursor-1440.png) | ![after](cursor-revealed-1440.png) | ![diff 0%](diff-cursor-revealed-1440-0.png) | ![diff 2%](diff-cursor-revealed-1440-2.png) |

**Desktop 1440 px: antigravity-unavailable**

| Before | After | Diff 0% | Diff tolerance (2%) |
|---|---|---|---|
| ![before](before-antigravity-1440.png) | ![after](antigravity-unavailable-1440.png) | ![diff 0%](diff-antigravity-unavailable-1440-0.png) | ![diff 2%](diff-antigravity-unavailable-1440-2.png) |

**390 px: hidden**

| Before | After | Diff 0% | Diff tolerance (2%) |
|---|---|---|---|
| ![before](before-390.png) | ![after](after-390.png) | ![diff 0%](diff-hidden-390-0.png) | ![diff 2%](diff-hidden-390-2.png) |

**390 px: loading**

| Before | After | Diff 0% | Diff tolerance (2%) |
|---|---|---|---|
| ![before](before-390.png) | ![after](loading-390.png) | ![diff 0%](diff-loading-390-0.png) | ![diff 2%](diff-loading-390-2.png) |

**390 px: revealed**

| Before | After | Diff 0% | Diff tolerance (2%) |
|---|---|---|---|
| ![before](before-390.png) | ![after](revealed-390.png) | ![diff 0%](diff-revealed-390-0.png) | ![diff 2%](diff-revealed-390-2.png) |

**390 px: unavailable**

| Before | After | Diff 0% | Diff tolerance (2%) |
|---|---|---|---|
| ![before](before-390.png) | ![after](claude-unavailable-390.png) | ![diff 0%](diff-unavailable-390-0.png) | ![diff 2%](diff-unavailable-390-2.png) |

**390 px: codex-hidden**

| Before | After | Diff 0% | Diff tolerance (2%) |
|---|---|---|---|
| ![before](before-codex-390.png) | ![after](codex-hidden-390.png) | ![diff 0%](diff-codex-hidden-390-0.png) | ![diff 2%](diff-codex-hidden-390-2.png) |

**390 px: codex-revealed**

| Before | After | Diff 0% | Diff tolerance (2%) |
|---|---|---|---|
| ![before](before-codex-390.png) | ![after](codex-revealed-390.png) | ![diff 0%](diff-codex-revealed-390-0.png) | ![diff 2%](diff-codex-revealed-390-2.png) |

**390 px: cursor-hidden**

| Before | After | Diff 0% | Diff tolerance (2%) |
|---|---|---|---|
| ![before](before-cursor-390.png) | ![after](cursor-hidden-390.png) | ![diff 0%](diff-cursor-hidden-390-0.png) | ![diff 2%](diff-cursor-hidden-390-2.png) |

**390 px: cursor-revealed**

| Before | After | Diff 0% | Diff tolerance (2%) |
|---|---|---|---|
| ![before](before-cursor-390.png) | ![after](cursor-revealed-390.png) | ![diff 0%](diff-cursor-revealed-390-0.png) | ![diff 2%](diff-cursor-revealed-390-2.png) |

**390 px: antigravity-unavailable**

| Before | After | Diff 0% | Diff tolerance (2%) |
|---|---|---|---|
| ![before](before-antigravity-390.png) | ![after](antigravity-unavailable-390.png) | ![diff 0%](diff-antigravity-unavailable-390-0.png) | ![diff 2%](diff-antigravity-unavailable-390-2.png) |
