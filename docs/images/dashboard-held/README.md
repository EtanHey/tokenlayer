# Held meter visual proof

Local server at 127.0.0.1:8449, GET-only, using the installed dashboard plist's environment.
No vendor collector was started; no live services or config were changed. Chrome Beta's dedicated
agent browser was used through Playwright CDP. Own tabs closed; browser lease released and browser stopped.

Before: origin/main server, overview derivations, overview.js and CSS. After: this branch.
The two captures used sequential reads of live data; unrelated read ages and percentages can advance.
Only short account labels are shown, with no account emails. These are local browser proofs, not a deployment.

| Width | Before | After |
|---|---|---|
| 1280 px | ![Before desktop](before-desktop.png) | ![After desktop](after-desktop.png) |
| 390 px | ![Before phone](before-phone.png) | ![After phone](after-phone.png) |

The quiet Fable meter keeps its value, loses the stale clock icon, and shows the full explanation.
After browser inspection: one held line, zero icons within it, no account emails in the list,
zero page errors. Both before and after images were opened and inspected.
