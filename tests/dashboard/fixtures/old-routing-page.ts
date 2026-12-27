// The Claude routing page as it was until PR w250, so the tests of its script (routing.js) keep running while that script is
// still here. The page itself is served from src/dashboard/page.ts and draws GET /api/routing-page (route.js); this file,
// those tests and routing.js go together in the clean-up PR.
import { assetURL } from "../../../src/dashboard/http-text";
import { page as before, type View } from "../../../src/dashboard/page";

const spanSeg = (id: string, label: string, field: string, spans: readonly (readonly [string, string])[], pressed: string) =>
  `<div class="seg span-seg" role="group" aria-label="${label}" id="${id}">` +
  spans.map(([value, text]) => `<button type="button" data-${field}="${value}" aria-pressed="${value === pressed}">${text}</button>`).join("") + `</div>`;

const spanFeedback = (id: string) => `<div class="span-feedback" id="${id}-feedback"><span role="status"></span><button type="button" class="btn ghost" hidden></button></div>`;

const ROUTING_ICONS = `<svg class="sprite" width="0" height="0" aria-hidden="true">
<symbol id="i-copy" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.8"/><path d="M10.5 3.2V3c0-.8-.6-1.5-1.5-1.5H4C3.2 1.5 2.5 2.2 2.5 3v5c0 .9.7 1.5 1.5 1.5h.2"/></symbol>
<symbol id="i-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="m3.5 8.5 3 3 6-7"/></symbol>
<symbol id="i-warn" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M8 2.2 14.5 13.5h-13z"/><path d="M8 6.5v3.2M8 11.6v.1" stroke-linecap="round"/></symbol>
<symbol id="i-clock" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="5.8"/><path d="M8 4.8V8l2.2 1.4"/></symbol>
<symbol id="i-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m6 3.5 4.5 4.5L6 12.5"/></symbol>
<symbol id="i-ext" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2.5h4v4M13.5 2.5 7.5 8.5M12 9.5V13c0 .3-.2.5-.5.5h-8a.5.5 0 0 1-.5-.5V5c0-.3.2-.5.5-.5H7"/></symbol>
<symbol id="i-tri" viewBox="0 0 10 9"><path d="M5 0 10 9H0z" fill="currentColor"/></symbol>
</svg>`;

// From the end of the title row to the end of the view.
const ROUTING_BODY = `</header>
<p class="load-status" id="load-status" role="status" hidden></p>
<section class="card panel" id="split" aria-labelledby="split-h">
<div class="split-head">
<h2 id="split-h">Fable split</h2>
<span class="state" id="split-state" role="status"><i></i><span>Reading…</span></span>
<button class="btn ghost" type="button" id="power-btn" aria-haspopup="dialog" hidden></button>
<span class="confirmed" id="split-confirmed" aria-live="polite"></span>
</div>
<p class="rule" id="rule"></p>
<p class="now" id="now" role="status"></p>
<p class="notice" id="notice" role="alert" hidden></p>
<p class="notice" id="power-error" role="alert" hidden></p>
<div class="lanes" id="lanes" role="table" aria-label="Where each model goes"></div>
</section>
<dialog class="split-dialog" id="power-dialog" aria-labelledby="power-h" aria-describedby="power-body">
<h3 id="power-h"></h3>
<p id="power-body"></p>
<form method="dialog">
<button class="btn ghost" id="power-cancel" type="submit" value="cancel" autofocus>Cancel</button>
<button class="btn primary" id="power-go" type="submit"></button>
</form>
</dialog>
<section class="card panel" id="traffic" aria-labelledby="traffic-h">
<div class="panel-head">
<h2 id="traffic-h">Tokens through the hub</h2>
<div class="end">${spanSeg("traffic-span", "Span", "span", [["48h", "48h"], ["7d", "7d"], ["30d", "30d"]], "48h")}</div>
</div>
<p class="panel-sub" id="traffic-sub">Every Claude request through the hub, by the account that served it.</p>
<div class="legend rt-legend" aria-label="Legend">
<span><i class="sw fable"></i>Fable</span><span><i class="sw haiku"></i>Haiku</span><span><i class="sw sonnet"></i>Sonnet</span><span><i class="sw opus"></i>Opus</span><span id="lg-other" hidden><i class="sw other"></i>Unknown models</span>
<span><svg class="tri" aria-hidden="true"><use href="#i-tri"/></svg>Rate-limited</span><span><i class="band"></i>Fable routing off</span><span id="lg-sofar"><i class="key-sofar"></i>Current hour so far</span>
</div>
${spanFeedback("traffic")}
<div id="traffic-rows"></div>
<div class="tip rt-tip" id="traffic-tip" role="status"></div>
</section>
<section class="card panel" id="threads" aria-labelledby="threads-h">
<div class="panel-head">
<h2 id="threads-h">Top threads</h2>
<div class="end">${spanSeg("threads-window", "Window", "window", [["3h", "3h"], ["24h", "24h"]], "3h")}</div>
</div>
<p class="panel-sub" id="threads-sub">The 10 threads that used the most Claude tokens.</p>
${spanFeedback("threads")}
<div class="th-table" role="table" aria-labelledby="threads-h">
<div class="th-head" role="row"><span role="columnheader">Thread</span><span role="columnheader">Tokens</span><span role="columnheader" class="r">Fable</span><span role="columnheader" class="r">Requests</span><span role="columnheader">Account</span><span role="columnheader">Active</span></div>
<div id="threads-rows"></div>
</div>
</section>
<section class="card panel" id="log" aria-labelledby="log-h">
<div class="panel-head">
<h2 id="log-h">Event log</h2>
<div class="end log-tabs" role="tablist" aria-label="Kind" id="log-tabs"></div>
</div>
<p class="panel-sub">What the router changed, newest first. Open a line for its steps.</p>
<div class="log" id="log-list"><p class="empty">Reading…</p></div>
<p class="log-foot">The page keeps the last 50 recorded steps.</p>
</section>
<p class="coverage">Not seen by the hub, so not counted here: M4 direct mode, Claude apps and claude.ai, and paid API-key traffic.</p>
</div>`;

export function page(token: string, view: View = "usage") {
  const html = before(token, view);
  if (view !== "routing") return html;
  const start = html.indexOf('<div id="route-view"'), body = html.indexOf("</header>", start), end = html.indexOf("\n</main>", body);
  return html.slice(0, start) + ROUTING_ICONS + '\n<div id="routing" class="wrap rt">\n<header class="top">' + html.slice(html.indexOf("\n<h1>", start), body)
    .replace(' id="top-meta"></span>', ">Which Claude account serves which model. Codex, Grok Build and Antigravity aren't routed here.</span>") + ROUTING_BODY +
    html.slice(end).replace(`<script src="${assetURL("/route.js")}" defer></script>`, (["/span-picker.js", "/model-families.js", "/routing.js"] as const).map((path) => `<script src="${assetURL(path)}" defer></script>`).join("\n"));
}
