// The Usage limits page as it was until PR w181, the Agents page as it was until PR w243 and the Spend page as it was until
// PR w247, so the browser tests of their script (overview.js) keep running while that script is still here. The pages
// themselves are served from src/dashboard/page.ts and draw GET /api/limits (limits.js), GET /api/agents-page (agents.js)
// and GET /api/spend-page (spend.js); this file, those tests and the old code in overview.js go together in the clean-up PR.
import { assetURL } from "../../../src/dashboard/http-text";
import { page as current, type View } from "../../../src/dashboard/page";

const chevron = (d: string) => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;

const spanFeedback = (id: string) => `<div class="span-feedback" id="${id}-feedback"><span role="status"></span><button type="button" class="btn ghost" hidden></button></div>`;

// From the end of the title row to the end of the view.
const USAGE_BODY = `</header>
<p class="load-status" id="load-status" role="status" hidden></p>
<div class="controls usage-bar">
<div class="tabs" role="tablist" aria-label="Labs" id="provider-tabs"></div>
<div class="seg" role="group" aria-label="Chart shows" id="show-mode"><button type="button" data-mode="remaining" aria-pressed="true">Remaining</button><button type="button" data-mode="drain" aria-pressed="false">Drain rate</button></div>
<div class="ctl-group forecast-group"><div class="seg" role="group" aria-label="Prediction" id="forecast-view"><button type="button" data-view="usual" aria-pressed="true">Usual week</button><button type="button" data-view="pace" aria-pressed="false">Recent pace</button></div>
<span class="ctl-group" id="burn-group" hidden><span class="ctl-label" id="burn-label">Pace over</span>
<div class="seg span-seg" role="group" aria-labelledby="burn-label" id="burn-window">${["1h", "3h", "6h", "24h", "7d"].map((w) => `<button type="button" data-window="${w}" aria-pressed="${w === "3h"}">${w}</button>`).join("")}</div></span></div>
<div class="range"><span id="range"></span><button class="icon-btn" type="button" id="range-prev" aria-label="One week earlier">${chevron("M10 3.5 5.5 8l4.5 4.5")}</button><button class="btn" type="button" id="range-today">Today</button><button class="icon-btn" type="button" id="range-next" aria-label="One week later">${chevron("m6 3.5 4.5 4.5L6 12.5")}</button></div>
</div>
${spanFeedback("burn")}
<div class="list-filter"><label class="search"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/></svg><input id="acct-search" type="search" placeholder="Search providers and accounts" aria-label="Search providers and accounts" autocomplete="off"></label><select id="acct-sort" class="pick" aria-label="Sort providers and accounts"><option value="default">Default</option><option value="left">Least left first</option><option value="reset">Soonest reset first</option><option value="runway">Shortest runway first</option></select></div>
<section class="busy-region" id="limits-region" aria-label="Usage limits per lab">
<div class="busy-veil" aria-hidden="true"><span class="busy-pill"><i class="spinner"></i><span id="busy-words">Loading…</span></span></div>
<div id="limits"></div>
<p class="empty" id="cards-empty" hidden></p>
</section>
<p class="sr-only" id="cards-announce" aria-live="polite"></p>
</div>`;

const AGENTS_BODY = `</header>
<p class="load-status" id="load-status" role="status" hidden></p>
<p class="page-sub">An agent is one Claude, Codex or T3 conversation.</p>
<div class="controls">
<div class="seg" role="group" aria-label="Macs" id="agents-macs"><button type="button" data-value="each" aria-pressed="true">Each Mac</button><button type="button" data-value="both" aria-pressed="false">Both Macs</button></div>
<div class="seg span-seg" role="group" aria-label="Span" id="agents-span"><button type="button" data-value="7d" aria-pressed="true">7d</button><button type="button" data-value="30d" aria-pressed="false">30d</button></div>
</div>
<section id="agents" aria-label="Agents per Mac">${spanFeedback("agents")}<div id="macs"></div></section>
</div>`;

/** Spend by project as it was until PR w247: today's page of the live hub, with the switch where its way back is. */
const spend = (token: string) => current(token, "hub").replace('<a class="btn ghost" href="/spend">Back to all spend</a>',
  '<div class="seg" role="group" aria-label="Source" id="spend-source"><button type="button" data-value="apps" aria-pressed="true">Daily history</button><button type="button" data-value="hub" aria-pressed="false">Live hub</button></div>')
  .replace("All spend has 90d and All.", "Switch to Daily history for 90d and All.");

export function page(token: string, view: View = "usage") {
  if (view === "spend" || view === "hub") return spend(token);
  const html = current(token, view);
  if (view === "agents") {
    const body = html.indexOf("</header>"), end = html.indexOf("\n</main>", body);
    return html.slice(0, body) + AGENTS_BODY + html.slice(end).replace(`<script src="${assetURL("/agents.js")}" defer></script>`,
      (["/span-picker.js", "/overview.js"] as const).map((path) => `<script src="${assetURL(path)}" defer></script>`).join("\n"));
  }
  if (view !== "usage") return html;
  const start = html.indexOf('<div id="usage-view"'), body = html.indexOf("</header>", start), end = html.indexOf("\n</main>", start);
  const script = (path: "/span-picker.js" | "/overview.js") => `<script src="${assetURL(path)}" defer></script>`;
  return html.slice(0, start) + html.slice(start, body).replace('id="top-meta"></span>', 'id="top-meta">Reading…</span>') + USAGE_BODY + html.slice(end)
    .replace(`<script src="${assetURL("/limits.js")}" defer></script>`, script("/span-picker.js") + "\n" + script("/overview.js"));
}
