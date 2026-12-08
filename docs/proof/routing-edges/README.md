# Routing-edge fixture evidence

Before: origin/main 2f08a6a, with only regression/capture tests added.
After: this commit's server/overview implementation. Fixed test clock
1796688000000, TZ=UTC; masked Account A/B, no hub or external data access.

Capture: `TZ=UTC IDENTITY_CLOCK=1796688000000 D2_SHOTS=<before|after>
bun test tests/dashboard/tools-render.test.ts -t 'routing blocked pool fixture'`.
Before also sets `W5_BASE=1`, suppressing only the assertions of fixed behavior.

At 1440 and 390 pixels, the same all-blocked fixture changes Pool empty from
"Not by Tue 15 Dec" to "Now", with disabled/signed-out reasons. Both after
images were visually inspected; the phone subtitle wraps within its stat column.
No layout, motion, controls or keyboard behavior changed. These are real page
renders using fixture data, not live or installed hub proof. The retained quota
headline is a quantity reading; the Pool empty stat describes serving availability.

Formal: pinned jar/JVM verified. Existing hub-routing runner matched 49/49
expected outcomes in 165.781 seconds, including adverse witnesses and mutants;
no invalid runs/design findings. Summary retained here. The separate forecast
binding checked 192 distinct states (384 generated); raw TLC output retained here.
No live hub, API, LaunchAgent, ClickHouse or config access was performed.

Published TLC receipts mask workstation paths; originals are retained privately.
Counts, outcome classifications and source/tool hashes are unchanged.
Pinned JVM version strings are masked where publication rules treat them as addresses.
