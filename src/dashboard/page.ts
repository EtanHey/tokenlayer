import { assetURL } from "./http-text";

// One HTML document per page. Each sidebar item is a real link to its own URL, rendered here on the server, so a deep
// link, a reload and back/forward all work with no client-side router, and the CSP stays script-src 'self'.
// "hub" is Spend by project's old page with only its live hub half, until that half moves to Claude routing.
export type View = "usage" | "agents" | "spend" | "hub" | "routing" | "missing";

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

/** The view a GET address shows; null when no page lives there. One trailing slash is forgiven. */
export function viewFor(pathname: string, search?: URLSearchParams): View | null {
  const path = pathname.length > 1 ? pathname.replace(/\/$/, "") : pathname;
  const view = PAGES.find((p) => p.path === path)?.view ?? null;
  return view === "spend" && search?.get("source") === "hub" ? "hub" : view;
}

const REFRESH = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M13.5 8A5.5 5.5 0 1 1 11.8 4"/><path d="M12.5 1.8v2.6H9.9"/></svg>';
const chevron = (d: string) => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;

function shell(token: string, view: View, title: string, body: string, scripts: ("/limits.js" | "/months.js" | "/agents.js" | "/spend.js" | "/routing.js" | "/overview.js" | "/model-families.js" | "/span-picker.js")[], copies = "") {
  const nav = PAGES.map((p) => `<a href="${p.path}" title="${p.title}"${p.view === view ? ' aria-current="page"' : ""}>` +
    `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">${p.icon}</svg>` +
    `<span class="label">${p.title}</span></a>`).join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="csrf-token" content="${token}">${copies && `\n<meta name="copies" content="${copies}">`}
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

/** Every page's title row (D1 change 5): the title, its one quiet line, then the same action pair on the right: when the
 * numbers on screen were read ("Updated HH:MM", "Reading…" before the first answer) and one Refresh. */
const header = (title: string, meta: string, metaId = "top-meta") => `<header class="top">
<h1>${title}</h1>
<span class="meta"${metaId ? ` id="${metaId}"` : ""}>${meta}</span>
<div class="actions"><span class="updated" id="updated">Reading…</span><button class="btn refresh" type="button" id="refresh-now" title="Refresh readings now">${REFRESH}<span class="btn-label">Refresh</span></button></div>
</header>
<p class="load-status" id="load-status" role="status" hidden></p>`;

/** A span picker: one shared segmented control (D2 .tl-seg), compact labels, the chosen one pressed. */
const spanSeg = (id: string, label: string, field: string, spans: readonly (readonly [string, string])[], pressed: string) =>
  `<div class="seg span-seg" role="group" aria-label="${label}" id="${id}">` +
  spans.map(([value, text]) => `<button type="button" data-${field}="${value}" aria-pressed="${value === pressed}">${text}</button>`).join("") + `</div>`;

const spanFeedback = (id: string) => `<div class="span-feedback" id="${id}-feedback"><span role="status"></span><button type="button" class="btn ghost" hidden></button></div>`;

const USAGE = `<div id="usage-view" class="wrap">
${header("Usage limits", "")}
<section class="limits" id="limits" aria-label="Usage limits per provider">
<div class="weeks" role="group" aria-label="Days shown"><button class="btn small ghost" type="button" id="to-now" aria-label="Back to now" hidden>Now</button><button class="icon-btn" type="button" id="earlier" aria-label="One week earlier">${chevron("M10 3.5 5.5 8l4.5 4.5")}</button><button class="icon-btn" type="button" id="later" aria-label="One week later" aria-disabled="true">${chevron("m6 3.5 4.5 4.5L6 12.5")}</button><span class="sr-only" role="status" id="shown"></span></div>
<div class="ruler" aria-hidden="true"><div class="days" id="days"><span class="at" id="at" hidden></span></div></div>
<div class="through is-now" id="now-line"></div><div class="through" id="hand-line" hidden></div>
<div id="cards"></div>
</section>
</div>`;

const AGENTS = `<div id="agents-view" class="wrap">
${header("Agents per Mac", "")}
<section class="limits agents" id="agents" aria-label="Agents per Mac">
<div class="when">${spanSeg("agents-span", "Span", "value", [["7d", "7d"], ["30d", "30d"]], "7d")}
<div class="weeks" role="group" aria-label="Days shown"><button class="btn small ghost" type="button" id="to-now" aria-label="Back to now" hidden>Now</button><button class="icon-btn" type="button" id="earlier" aria-label="One week earlier" aria-disabled="true">${chevron("M10 3.5 5.5 8l4.5 4.5")}</button><button class="icon-btn" type="button" id="later" aria-label="One week later" aria-disabled="true">${chevron("m6 3.5 4.5 4.5L6 12.5")}</button><span class="sr-only" role="status" id="shown"></span></div></div>
<div class="ruler" aria-hidden="true"><div class="days" id="days"><span class="at" id="at" hidden></span></div></div>
<div id="cards"></div>
</section>
</div>`;

// It wears the Agents page's classes too: the same ruler, spans and arrows (app.css).
const SPEND = `<div id="projects-view" class="wrap">
${header("Spend by project", "")}
<section class="limits agents spend" id="projects" aria-label="Spend by project">
<div class="when">${spanSeg("span", "Range", "value", [["week", "Week"], ["30d", "30d"], ["90d", "90d"], ["all", "All"]], "week")}
<div class="weeks" role="group" aria-label="Week shown"><button class="btn small ghost" type="button" id="to-now" aria-label="Back to now" hidden>Now</button><button class="icon-btn" type="button" id="earlier" aria-label="One week earlier">${chevron("M10 3.5 5.5 8l4.5 4.5")}</button><button class="icon-btn" type="button" id="later" aria-label="One week later" aria-disabled="true">${chevron("m6 3.5 4.5 4.5L6 12.5")}</button><span class="sr-only" role="status" id="shown"></span></div></div>
<div class="ruler" aria-hidden="true"><div class="days" id="days"><span class="at" id="at" hidden></span></div></div>
<div id="cards"></div>
<p class="elsewhere"><a href="/spend?source=hub">Claude traffic through the live hub</a></p>
</section>
</div>`;

// The live hub half of the page before this one, drawn by overview.js. Out in the next PR: this body, the "hub" view,
// and the link above.
const HUB = `<div id="spend-view" class="wrap">
${header("Spend by project", "")}
<div class="controls">
<a class="btn ghost" href="/spend">Back to all spend</a>
<div class="seg" role="group" aria-label="Split bars by" id="spend-by"><button type="button" data-value="agent" aria-pressed="true">By agent</button><button type="button" data-value="location" aria-pressed="false">By where it ran</button><button type="button" data-value="model" aria-pressed="false">By model</button></div>
</div>
<section id="spend" class="card panel" aria-labelledby="spend-sub">
<div class="panel-head"><p class="panel-sub" id="spend-sub"></p><span class="read" id="spend-read"></span>
${spanSeg("spend-span", "Span", "value", [["week", "This week"], ["lastweek", "Last week"], ["30d", "30d"], ["90d", "90d"], ["all", "All"]], "week")}</div>
<p class="seg-help" id="spend-span-help" hidden>The live hub reaches back 30 days. All spend has 90d and All.</p>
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
${header("Claude routing", "Which Claude account serves which model. Codex, Grok Build and Antigravity aren't routed here.", "")}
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

const MISSING = `<div class="wrap narrow missing">
<h1>Page not found</h1>
<p>There is no page at this address. <a href="/">Go to Usage limits</a></p>
</div>`;

/** `copies`: what the page may call this login's copies in the browser's store. Only Spend by project asks for it. */
export function page(token: string, view: View = "usage", copies = "") {
  if (view === "hub") return shell(token, "spend", "Spend by project – Tokenlayer", HUB, ["/span-picker.js", "/model-families.js", "/overview.js"]);
  const name = PAGES.find((p) => p.view === view)?.title;
  const title = view === "usage" ? "Tokenlayer" : `${name ?? "Page not found"} – Tokenlayer`;
  if (view === "routing") return shell(token, view, title, ROUTING, ["/span-picker.js", "/model-families.js", "/routing.js"]);
  if (view === "missing") return shell(token, view, title, MISSING, []);
  if (view === "spend") return shell(token, view, title, SPEND, ["/months.js", "/spend.js"], copies);
  if (view === "agents") return shell(token, view, title, AGENTS, ["/months.js", "/agents.js"]);
  return shell(token, view, title, USAGE, ["/months.js", "/limits.js"]);
}
