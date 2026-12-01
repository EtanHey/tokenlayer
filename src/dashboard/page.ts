import { assetURL } from "./http-text";

// One HTML document per page. Each sidebar item is a real link to its own URL, rendered here on the server, so a deep
// link, a reload and back/forward all work with no client-side router, and the CSP stays script-src 'self'.
export type View = "usage" | "agents" | "spend" | "routing" | "missing";

/** The pages, in sidebar order. The path is the page's URL; the server maps it back to its view. */
export const PAGES = [
  { view: "usage", path: "/", title: "Usage limits",
    icon: '<path d="M2.5 11a5.5 5.5 0 1 1 11 0"/><path d="M8 11l2.6-3.4"/>' },
  { view: "agents", path: "/agents", title: "Agents per Mac",
    icon: '<rect x="2" y="3" width="12" height="8" rx="1.5" stroke-linejoin="round"/><path d="M5.5 13.5h5"/>' },
  { view: "spend", path: "/spend", title: "Spend by project",
    icon: '<path d="M2 4.5c0-.6.4-1 1-1h3l1.5 1.5H13c.6 0 1 .4 1 1V12c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1z" stroke-linejoin="round"/>' },
  { view: "routing", path: "/routing", title: "Routing",
    icon: '<path d="M3 4.5h6M12 4.5h1M3 11.5h1M7 11.5h6"/><circle cx="10.5" cy="4.5" r="1.5"/><circle cx="5.5" cy="11.5" r="1.5"/>' },
] as const satisfies readonly { view: View; path: string; title: string; icon: string }[];

/** The view a GET path shows; null when no page lives there. One trailing slash is forgiven. */
export function viewFor(pathname: string): View | null {
  const path = pathname.length > 1 ? pathname.replace(/\/$/, "") : pathname;
  return PAGES.find((p) => p.path === path)?.view ?? null;
}

const REFRESH = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M13.5 8A5.5 5.5 0 1 1 11.8 4"/><path d="M12.5 1.8v2.6H9.9"/></svg>';
const chevron = (d: string) => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;

function shell(token: string, view: View, title: string, body: string, scripts: ("/routing.js" | "/overview.js")[]) {
  const nav = PAGES.map((p) => `<a href="${p.path}" title="${p.title}"${p.view === view ? ' aria-current="page"' : ""}>` +
    `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">${p.icon}</svg>` +
    `<span class="label">${p.title}</span></a>`).join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="csrf-token" content="${token}">
<title>${title}</title>
<link rel="stylesheet" href="${assetURL("/app.css")}">
<script src="${assetURL("/shell.js")}"></script>
</head>
<body data-page="${view}">
<div class="app" id="app">
<aside class="side">
<a class="brand" href="/" aria-label="Tokenlayer: go to Usage limits"><svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true"><rect x="2" y="12" width="4" height="8" rx="1.5" fill="currentColor"/><rect x="9" y="7" width="4" height="13" rx="1.5" fill="currentColor"/><rect x="16" y="2" width="4" height="18" rx="1.5" fill="currentColor" opacity=".45"/></svg><span class="label">Tokenlayer</span></a>
<nav class="nav" aria-label="Pages">
${nav}
</nav>
<button class="rail-toggle" type="button" id="rail-toggle" aria-label="Collapse the sidebar" aria-expanded="true">${chevron("M10 3.5 5.5 8l4.5 4.5")}</button>
<div class="side-foot label">Times are Israel time.</div>
</aside>
<main>
${body}
</main>
</div>
${scripts.map((s) => `<script src="${assetURL(s)}" defer></script>`).join("\n")}
</body>
</html>`;
}

const header = (title: string, meta: string, refresh = "Refresh all") => `<header class="top">
<h1>${title}</h1>
<span class="meta" id="top-meta">${meta}</span>
<div class="actions"><button class="btn primary" type="button" id="refresh-now">${REFRESH}${refresh}</button></div>
</header>
<p class="load-status" id="load-status" role="status" hidden></p>`;

const USAGE = `<div id="usage-view" class="wrap">
${header("Usage limits", "Reading…")}
<div class="tabs" role="tablist" aria-label="Labs" id="provider-tabs"></div>
<div class="controls">
<div class="seg" role="group" aria-label="Chart shows" id="show-mode"><button type="button" data-mode="remaining" aria-pressed="true">Remaining</button><button type="button" data-mode="drain" aria-pressed="false">Drain rate</button></div>
<span class="ctl-group"><span class="ctl-label" id="burn-label">Pace from the last</span>
<div class="seg" role="group" aria-labelledby="burn-label" id="burn-window"><button type="button" data-window="1h" aria-pressed="false">1 h</button><button type="button" data-window="3h" aria-pressed="true">3 h</button><button type="button" data-window="6h" aria-pressed="false">6 h</button></div></span>
<button class="btn ghost" type="button" id="jump-accounts">Accounts</button>
<div class="range"><span id="range"></span><button class="icon-btn" type="button" id="range-prev" aria-label="One week earlier">${chevron("M10 3.5 5.5 8l4.5 4.5")}</button><button class="btn" type="button" id="range-today">Today</button><button class="icon-btn" type="button" id="range-next" aria-label="One week later">${chevron("m6 3.5 4.5 4.5L6 12.5")}</button></div>
</div>
<section id="limits" aria-label="Usage limits per lab"></section>
<section id="accounts-list" aria-label="Accounts">
<div class="list-filter"><label class="search"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/></svg><input id="acct-search" type="search" placeholder="Search by account name" autocomplete="off"></label><select id="acct-sort" class="pick" aria-label="Sort accounts"><option value="default">Default</option><option value="left">Least left first</option><option value="reset">Soonest reset first</option><option value="runway">Shortest runway first</option></select></div>
<div id="acct-groups"></div>
</section>
</div>`;

const AGENTS = `<div id="agents-view" class="wrap">
${header("Agents per Mac", "", "Refresh")}
<p class="page-sub">An agent is one Claude, Codex or T3 conversation.</p>
<section id="agents" aria-label="Agents per Mac"><div id="macs"></div></section>
</div>`;

const SPEND = `<div id="spend-view" class="wrap">
${header("Spend by project", "", "Refresh")}
<section id="spend" class="card panel" aria-labelledby="spend-sub">
<div class="panel-head"><p class="panel-sub" id="spend-sub">Tokens per project this week.</p><span class="read" id="spend-read"></span></div>
<div id="spend-rows"></div>
</section>
</div>`;

const icon = (d: string, w = "1.5") => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
/** Routing's icons, one symbol each, referenced with <use> from routing.js. */
const ROUTING_ICONS = `<svg class="sprite" width="0" height="0" aria-hidden="true">
<symbol id="i-copy" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.8"/><path d="M10.5 3.2V3c0-.8-.6-1.5-1.5-1.5H4C3.2 1.5 2.5 2.2 2.5 3v5c0 .9.7 1.5 1.5 1.5h.2"/></symbol>
<symbol id="i-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="m3.5 8.5 3 3 6-7"/></symbol>
<symbol id="i-warn" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M8 2.2 14.5 13.5h-13z"/><path d="M8 6.5v3.2M8 11.6v.1" stroke-linecap="round"/></symbol>
<symbol id="i-clock" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="5.8"/><path d="M8 4.8V8l2.2 1.4"/></symbol>
<symbol id="i-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m6 3.5 4.5 4.5L6 12.5"/></symbol>
<symbol id="i-ext" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2.5h4v4M13.5 2.5 7.5 8.5M12 9.5V13c0 .3-.2.5-.5.5h-8a.5.5 0 0 1-.5-.5V5c0-.3.2-.5.5-.5H7"/></symbol>
<symbol id="i-tri" viewBox="0 0 10 9"><path d="M5 0 10 9H0z" fill="currentColor"/></symbol>
</svg>`;

// Routing: the Fable split (a two-lane route diagram that is also the chart legend), tokens per hour per account,
// the top threads and the event log. One plain line per section at most. routing.js fills it from the existing GETs;
// every write goes through the same endpoints, CSRF and lock as before.
const ROUTING = `${ROUTING_ICONS}
<div id="routing" class="wrap rt">
<header class="top">
<h1>Routing</h1>
<span class="meta">Which Claude account serves which model</span>
<div class="actions"><span class="read" id="read-at"></span><button class="btn" type="button" id="read-now">${REFRESH}Read now</button></div>
</header>
<p class="load-status" id="load-status" role="status" hidden></p>
<section class="card panel" id="split" aria-labelledby="split-h">
<div class="split-head">
<h2 id="split-h">Fable split</h2>
<span class="state" id="split-state"><i></i><span>Reading…</span></span>
<span class="confirmed" id="split-confirmed"></span>
<div class="split-ctl">
<label class="ctl-label" for="fable-account">Fable account</label>
<select class="pick" id="fable-account" aria-label="Fable account"></select>
<button class="btn ghost" type="button" id="options-btn" aria-expanded="false" aria-controls="pop-options">Options</button>
<button class="btn ghost" type="button" id="power-btn" aria-expanded="false" aria-controls="pop-power" disabled>Turn on</button>
</div>
</div>
<p class="warn gap" id="split-gap" hidden><svg aria-hidden="true"><use href="#i-warn"/></svg><span></span></p>
<p class="suggest" id="suggest"></p>
<p class="notice" id="notice" role="alert" hidden></p>
<div class="lanes" id="lanes" role="table" aria-label="Where each model goes"></div>
<p class="spill" id="spill" hidden><svg viewBox="0 0 28 10" aria-hidden="true"><path d="M1 5h22" stroke="#bdbdbd" stroke-width="2" stroke-dasharray="3 3"/><path d="M21 1l5 4-5 4" fill="none" stroke="#bdbdbd" stroke-width="1.6"/></svg><span></span></p>
</section>
<section class="card panel" id="traffic" aria-labelledby="traffic-h">
<div class="panel-head">
<h2 id="traffic-h">Tokens per hour, last 48 hours</h2>
<div class="end legend" aria-label="Legend">
<span><i class="sw fable"></i>Fable</span><span><i class="sw haiku"></i>Haiku</span><span><i class="sw sonnet"></i>Sonnet</span><span><i class="sw opus"></i>Opus</span><span id="lg-other" hidden><i class="sw other"></i>Other models</span>
<span><svg class="tri" aria-hidden="true"><use href="#i-tri"/></svg>Rate-limited</span><span><i class="band"></i>Split off</span>
</div>
</div>
<p class="panel-sub">Every Claude request through the hub, by the account that served it.</p>
<div id="traffic-rows"><p class="empty">Reading…</p></div>
<div class="tip rt-tip" id="traffic-tip" role="status"></div>
</section>
<section class="card panel" id="threads" aria-labelledby="threads-h">
<div class="panel-head">
<h2 id="threads-h">Top threads</h2>
<div class="end"><div class="seg" role="group" aria-label="Window" id="threads-window"><button type="button" data-window="3h" aria-pressed="true">3 h</button><button type="button" data-window="24h" aria-pressed="false">24 h</button></div></div>
</div>
<p class="panel-sub" id="threads-sub">The 10 threads that used the most Claude tokens in the last 3 hours.</p>
<div class="th-table" role="table" aria-labelledby="threads-h">
<div class="th-head" role="row"><span role="columnheader">Thread</span><span role="columnheader">Tokens</span><span role="columnheader" class="r">Fable</span><span role="columnheader" class="r">Requests</span><span role="columnheader">Account</span><span role="columnheader">Active</span></div>
<div id="threads-rows"><p class="empty">Reading…</p></div>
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
</div>
<div class="pop" id="pop-power" data-state="closed" role="dialog" aria-modal="false" aria-labelledby="power-h">
<h3 id="power-h"></h3>
<p id="power-body"></p>
<div class="row-btns"><button class="btn small" type="button" data-close>Cancel</button><button class="btn small primary" type="button" id="power-go"></button></div>
</div>
<div class="pop" id="pop-options" data-state="closed" role="dialog" aria-modal="false" aria-labelledby="options-h">
<h3 id="options-h">Split options</h3>
<label class="sel">When the Fable account hits its Fable cap
<select class="pick" id="opt-spillover"><option value="auto">Wait while resets remain, then spill</option><option value="false">Always wait for a reset</option><option value="true">Always spill to the other account</option></select>
</label>
<label class="opt"><input type="checkbox" id="opt-strict"><span><span id="opt-strict-t">Keep the Fable account for Fable only</span><small id="opt-strict-s">Other models use the other account.</small></span></label>
<label class="opt"><input type="checkbox" id="opt-spill"><span><span id="opt-spill-t">Spill other models to the Fable account when the other is capped</span><small>Saves straight away.</small></span></label>
<label class="opt"><input type="checkbox" id="opt-allow"><span><span id="opt-allow-t">Allow other models on the Fable account anyway</span><small>Overrides the Fable-only reserve.</small></span></label>
<p class="note" id="opt-note"></p>
<div class="row-btns"><button class="btn small" type="button" data-close>Cancel</button><button class="btn small primary" type="button" id="opt-apply">Apply</button></div>
</div>
<div class="pop" id="pop-reset" data-state="closed" role="dialog" aria-modal="false" aria-labelledby="reset-h">
<div data-view="menu">
<h3 id="reset-h">Resets on <span class="r-acct"></span></h3>
<p><span class="r-left"></span>. A reset refunds Fable use only.</p>
<div class="menu">
<button type="button" data-go="press">I pressed a reset in Claude<small>Clears the hub's cooldown and counts one down.</small></button>
<button type="button" data-go="count">Correct the count<small>Set it to what Claude shows.</small></button>
<a href="https://claude.ai/settings/usage" target="_blank" rel="noopener">${icon('<path d="M9.5 2.5h4v4M13.5 2.5 7.5 8.5M12 9.5V13c0 .3-.2.5-.5.5h-8a.5.5 0 0 1-.5-.5V5c0-.3.2-.5.5-.5H7"/>')}Open Claude usage settings</a>
</div>
<p class="note" id="reset-policy"></p>
</div>
<div data-view="press" hidden>
<h3>Record the reset you pressed?</h3>
<p id="press-body"></p>
<p class="pop-error" id="press-error" role="alert" hidden></p>
<div class="row-btns"><button class="btn small" type="button" data-go="menu">Back</button><button class="btn small primary" type="button" id="press-go">Record it</button><button class="btn small primary" type="button" id="press-retry" hidden>Retry the same operation</button></div>
</div>
<div data-view="count" hidden>
<h3>Resets left on <span class="r-acct"></span></h3>
<div class="stepper"><button class="icon-btn" type="button" data-step="-1" aria-label="One fewer">−</button><b id="count-n" aria-live="polite">0</b><button class="icon-btn" type="button" data-step="1" aria-label="One more">+</button></div>
<label class="check"><input type="checkbox" id="count-ok">I checked this count in Claude</label>
<p class="pop-error" id="count-error" role="alert" hidden></p>
<div class="row-btns"><button class="btn small" type="button" data-go="menu">Back</button><button class="btn small primary" type="button" id="count-go" disabled>Save count</button></div>
</div>
</div>`;

const MISSING = `<div class="wrap narrow missing">
<h1>Page not found</h1>
<p>There is no page at this address. <a href="/">Go to Usage limits</a></p>
</div>`;

export function page(token: string, view: View = "usage") {
  const name = PAGES.find((p) => p.view === view)?.title;
  const title = view === "usage" ? "Tokenlayer" : `${name ?? "Page not found"} – Tokenlayer`;
  if (view === "routing") return shell(token, view, title, ROUTING, ["/routing.js"]);
  if (view === "missing") return shell(token, view, title, MISSING, []);
  return shell(token, view, title, view === "agents" ? AGENTS : view === "spend" ? SPEND : USAGE, ["/overview.js"]);
}
