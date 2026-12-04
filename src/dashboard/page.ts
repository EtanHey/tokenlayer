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
  { view: "routing", path: "/routing", title: "Claude routing",
    icon: '<path d="M3 4.5h6M12 4.5h1M3 11.5h1M7 11.5h6"/><circle cx="10.5" cy="4.5" r="1.5"/><circle cx="5.5" cy="11.5" r="1.5"/>' },
] as const satisfies readonly { view: View; path: string; title: string; icon: string }[];

/** The view a GET path shows; null when no page lives there. One trailing slash is forgiven. */
export function viewFor(pathname: string): View | null {
  const path = pathname.length > 1 ? pathname.replace(/\/$/, "") : pathname;
  return PAGES.find((p) => p.path === path)?.view ?? null;
}

const REFRESH = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M13.5 8A5.5 5.5 0 1 1 11.8 4"/><path d="M12.5 1.8v2.6H9.9"/></svg>';
const chevron = (d: string) => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;

function shell(token: string, view: View, title: string, body: string, scripts: ("/routing.js" | "/overview.js" | "/model-families.js")[]) {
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
${scripts.length ? `<script src="${assetURL("/span-picker.js")}" defer></script>` : ""}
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

const spanFeedback = (id: string) => `<div class="span-feedback" id="${id}-feedback"><span role="status"></span><button type="button" class="btn ghost" hidden></button></div>`;

const USAGE = `<div id="usage-view" class="wrap">
${header("Usage limits", "Reading…")}
<div class="tabs" role="tablist" aria-label="Labs" id="provider-tabs"></div>
<div class="controls">
<div class="seg" role="group" aria-label="Chart shows" id="show-mode"><button type="button" data-mode="remaining" aria-pressed="true">Remaining</button><button type="button" data-mode="drain" aria-pressed="false">Drain rate</button></div>
<div class="seg" role="group" aria-label="Prediction" id="forecast-view"><button type="button" data-view="usual" aria-pressed="true">Usual week</button><button type="button" data-view="pace" aria-pressed="false">Recent pace</button></div>
<span class="ctl-group"><span class="ctl-label" id="burn-label">Pace from the last</span>
<div class="seg" role="group" aria-labelledby="burn-label" id="burn-window"><button type="button" data-window="1h" aria-pressed="false">1 h</button><button type="button" data-window="3h" aria-pressed="true">3 h</button><button type="button" data-window="6h" aria-pressed="false">6 h</button></div></span>
<button class="btn ghost" type="button" id="jump-accounts">Accounts</button>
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

const AGENTS = `<div id="agents-view" class="wrap">
${header("Agents per Mac", "", "Refresh")}
<p class="page-sub">An agent is one Claude, Codex or T3 conversation.</p>
<div class="controls">
<div class="seg" role="group" aria-label="Span" id="agents-span"><button type="button" data-value="7d" aria-pressed="true">7 d</button><button type="button" data-value="30d" aria-pressed="false">30 d</button></div>
<div class="seg" role="group" aria-label="Macs" id="agents-macs"><button type="button" data-value="each" aria-pressed="true">Each Mac</button><button type="button" data-value="both" aria-pressed="false">Both Macs</button></div>
</div>
<section id="agents" aria-label="Agents per Mac">${spanFeedback("agents")}<div id="macs"></div></section>
</div>`;

const SPEND = `<div id="spend-view" class="wrap">
${header("Spend by project", "", "Refresh")}
<div class="controls">
<div class="seg" role="group" aria-label="Source" id="spend-source"><button type="button" data-value="apps" aria-pressed="true">Daily history</button><button type="button" data-value="hub" aria-pressed="false">Live hub</button></div>
<div class="seg" role="group" aria-label="Span" id="spend-span"><button type="button" data-value="week" aria-pressed="true">This week</button><button type="button" data-value="lastweek" aria-pressed="false">Last week</button><button type="button" data-value="30d" aria-pressed="false">30 days</button><button type="button" data-value="90d" aria-pressed="false">90 days</button><button type="button" data-value="all" aria-pressed="false">All</button></div>
<div class="seg" role="group" aria-label="Split bars by" id="spend-by"><button type="button" data-value="agent" aria-pressed="true">By agent</button><button type="button" data-value="location" aria-pressed="false">By where it ran</button><button type="button" data-value="model" aria-pressed="false">By model</button></div>
</div>
<section id="spend" class="card panel" aria-labelledby="spend-sub">
<div class="panel-head"><p class="panel-sub" id="spend-sub"></p><span class="read" id="spend-read"></span></div>
${spanFeedback("spend")}
<div id="spend-strip"></div>
<div id="spend-rows"></div>
</section>
</div>`;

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

// Routing: the Fable split (the automatic rule, what the hub does now, and a route diagram per account that is also the
// chart legend), tokens per hour per account, the top threads and the event log. One plain line per section at most.
// The split can be turned on or off here. The hub handles account routing automatically.
const ROUTING = `${ROUTING_ICONS}
<div id="routing" class="wrap rt">
<header class="top">
<h1>Claude routing</h1>
<span class="meta">Which Claude account serves which model. Codex, Grok Build and Antigravity aren't routed here.</span>
<div class="actions"><span class="read" id="read-at"></span><button class="btn" type="button" id="read-now">${REFRESH}Read now</button></div>
</header>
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
<div class="end traffic-end">
<div class="legend" aria-label="Legend">
<span><i class="sw fable"></i>Fable</span><span><i class="sw haiku"></i>Haiku</span><span><i class="sw sonnet"></i>Sonnet</span><span><i class="sw opus"></i>Opus</span><span id="lg-other" hidden><i class="sw other"></i>Unknown models</span>
<span><svg class="tri" aria-hidden="true"><use href="#i-tri"/></svg>Rate-limited</span><span><i class="band"></i>Fable routing off</span>
</div>
<div class="seg" role="group" aria-label="Span" id="traffic-span"><button type="button" data-span="48h" aria-pressed="true">48 h</button><button type="button" data-span="7d" aria-pressed="false">7 d</button><button type="button" data-span="30d" aria-pressed="false">30 d</button></div>
</div>
</div>
<p class="panel-sub" id="traffic-sub">Every Claude request through the hub, by the account that served it.</p>
${spanFeedback("traffic")}
<div id="traffic-rows"></div>
<div class="tip rt-tip" id="traffic-tip" role="status"></div>
</section>
<section class="card panel" id="threads" aria-labelledby="threads-h">
<div class="panel-head">
<h2 id="threads-h">Top threads</h2>
<div class="end"><div class="seg" role="group" aria-label="Window" id="threads-window"><button type="button" data-window="3h" aria-pressed="true">3 h</button><button type="button" data-window="24h" aria-pressed="false">24 h</button></div></div>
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

const MISSING = `<div class="wrap narrow missing">
<h1>Page not found</h1>
<p>There is no page at this address. <a href="/">Go to Usage limits</a></p>
</div>`;

export function page(token: string, view: View = "usage") {
  const name = PAGES.find((p) => p.view === view)?.title;
  const title = view === "usage" ? "Tokenlayer" : `${name ?? "Page not found"} – Tokenlayer`;
  if (view === "routing") return shell(token, view, title, ROUTING, ["/model-families.js", "/routing.js"]);
  if (view === "missing") return shell(token, view, title, MISSING, []);
  if (view === "spend") return shell(token, view, title, SPEND, ["/model-families.js", "/overview.js"]);
  return shell(token, view, title, view === "agents" ? AGENTS : USAGE, ["/overview.js"]);
}
