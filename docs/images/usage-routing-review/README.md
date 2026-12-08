# Routed forecast review fixes — fixture proof

Status: local fixture proof; installed hub/writer proof remains lead-owned.

Before source: PR #316 head `8f5822e6ed2dd7cda1463c8ab9f059cc7b442db7`, assembled with its own shared dispatcher. Both capture runs use the same fixture/browser clock. Labels are masked. The two scenarios run through the actual dashboard handler and browser script at 1440 and 390 px.

| Scenario | Before | After |
| --- | --- | --- |
| Cooling account, desktop | [Now despite remaining capacity](before/review-cooldown-1440.png) | [Future exhaustion after recovery](after/review-cooldown-1440.png) |
| Cooling account, phone | [Now](before/review-cooldown-390.png) | [Future exhaustion](after/review-cooldown-390.png) |
| Unknown serving pace, desktop | [Idle zero misread as safe](before/review-unknown-1440.png) | [Unknown demand, no projected line](after/review-unknown-1440.png) |
| Unknown serving pace, phone | [Not by date and zero demand](before/review-unknown-390.png) | [Explicit unknown demand](after/review-unknown-390.png) |

All eight full-size images inspected. Cooldown changes Pool empty from Now to the future account exhaustion. Unknown-demand scenes show Unknown for pool/first exhaustion and pace, remove the dashed prediction and reset gain, and retain the recorded line. Phone frames remain within 390 px.

The disabled-account weekly headline still counts disabled quota; this is an existing separately rowed lead follow-up from the meter lane, outside these forecast fixes. These images preserve it.

Regression command: `TZ=UTC bun test tests/usage/routed-projection.test.ts tests/dashboard/pool-routing.test.ts`: RED 20 pass / 5 fail at the original head; GREEN 25 pass / 0 fail after fixes. The remote extraction failure test builds and runs usage/main.ts, executes its actual remote program with local transport fixtures, and forces routingEnvelope to throw; fresh own-pace output must still publish.

Render command: `TZ=UTC bun test tests/dashboard/tools-render.test.ts -t 'routing review cooldown'` with the saved clock and screenshot destination: 2 pass / 0 fail, 14 assertions. Baseline capture mode deliberately omits the corrected-behavior assertions; its passing run is capture evidence only.

Full UTC suite: `TZ=UTC bun scripts/test-temp-cleanup.ts` passed 2314 / 284 skip / 0 fail, 55,327 assertions across 264 files, 176.58 seconds. ClickHouse binary unavailable; its integration cases remain skipped. Final focused rerun adds the explicit first-empty assertion: 25 / 0, 141 assertions. Typecheck and session-date audit passed. Unminified Bun 1.4.4 usage writer bundle: 51,323 bytes.
