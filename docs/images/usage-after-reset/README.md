# Usage after reset: fixture proof

Before: browser assets from base 4ac66bf49dabe7b98e1e3eb52beaad22eb00f927,
served by the render harness with the base `reset-since` API state reconstructed
from the regression fixture. This is a browser fixture comparison, not an installed
app or live account capture. Both runs use the same `IDENTITY_CLOCK`.

After: branch browser assets and the same expired-header fixture, interpreted by
`meter`, `seasonalPath` and `roughPath`. Each account keeps its own history and
rates. The after account and pool views show the step back to full, inferred
capacity through Now, and a forecast that uses measured historical rates.
The measured captures show a newer OAuth recovery reading taking over.

Captures: 1440 px and 390 px, account b and Both accounts, dark theme. Crops
are padded with black to equal dimensions for ImageMagick comparison.
`diff-metrics.json` records changed pixels at 0% and 5% tolerance. Changes are
expected: the value, reset, prediction and line all change. No motion was added.

Reproduce: set `D2_SHOTS` to an owned output directory, optionally pin
`IDENTITY_CLOCK` to one clock for both runs, then run:

```
bun test ./tests/dashboard/tools-render.test.ts --test-name-pattern 'reset capacity'
```

For the before arm, `U2_BASE` points to exported `base-overview.js` and
`base-app.css`; `RESET_BASE=1` supplies the base API state. No live services are
used. The real GET handler's inferred forecast is independently covered by
`tests/dashboard/overview-api.test.ts`; source selection and the bundled remote
program by `tests/usage/after-reset.test.ts`.
