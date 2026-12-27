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

/** The view a GET address shows; null when no page lives there. One trailing slash is forgiven. */
export function viewFor(pathname: string): View | null {
  const path = pathname.length > 1 ? pathname.replace(/\/$/, "") : pathname;
  return PAGES.find((p) => p.path === path)?.view ?? null;
}
/** Where an address that has moved leads: the live hub half of Spend is "Who uses it" on Claude routing now. */
export function movedTo(pathname: string, search: URLSearchParams): string | null {
  if (viewFor(pathname) !== "spend" || search.get("source") !== "hub") return null;
  const span = search.get("spend") ?? search.get("span") ?? "week";
  return "/routing?uses=" + (span === "week" || span === "lastweek" ? span : "30d") + "#who"; // it reached back 30 days at most
}

const REFRESH = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M13.5 8A5.5 5.5 0 1 1 11.8 4"/><path d="M12.5 1.8v2.6H9.9"/></svg>';
const chevron = (d: string) => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;

function shell(token: string, view: View, title: string, body: string, scripts: ("/limits.js" | "/months.js" | "/agents.js" | "/spend.js" | "/route.js")[], copies = "") {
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
</section>
</div>`;

// Claude routing wears the Agents page's classes too: the same ruler and spans (app.css). The cards, the lists and the log are
// drawn by route.js; the order can be turned on or off here, and the hub does the rest by itself.
const ROUTING = `<div id="route-view" class="wrap">
${header("Claude routing", "")}
<section class="limits agents route" id="route" aria-label="Claude routing">
<div class="when">${spanSeg("span", "Shown", "value", [["plan", "Plan"], ["48h", "48h"], ["7d", "7d"], ["30d", "30d"]], "plan")}</div>
<div class="ruler" aria-hidden="true"><div class="days" id="days"><span class="at" id="at" hidden></span></div></div>
<div class="board"><div class="through is-now" id="now-line" hidden></div><div class="through" id="hand-line" hidden></div>
<div id="cards"></div></div>
<section class="card order" id="order" aria-labelledby="order-h">
<h2 id="order-h">Order of the accounts</h2>
<span class="state" id="state" role="status"><i></i><span>Reading…</span></span>
<span class="since" id="since" aria-live="polite"></span>
<button class="btn ghost" type="button" id="power" aria-haspopup="dialog" hidden></button>
<p class="notice" id="notice" role="alert" hidden></p>
<p class="notice" id="power-error" role="alert" hidden></p>
</section>
<section class="card uses" id="who" aria-labelledby="who-h">
<div class="cap"><h2 id="who-h">Who uses it</h2>
<div class="seg" role="group" aria-label="Threads or projects" id="kind"><button type="button" data-value="threads" aria-pressed="true">Threads</button><button type="button" data-value="projects" aria-pressed="false">Projects</button></div>
<div class="seg" role="group" aria-label="Time" id="win"></div>
<ul class="names" id="names"></ul></div>
<div id="list" role="list" aria-labelledby="who-h" tabindex="-1"></div>
<p class="foot">Only what goes through the hub: not the M4's direct mode, the Claude apps, claude.ai or paid API keys.</p>
<div class="val" id="row-val" hidden></div>
</section>
<section class="card log_" id="log" aria-label="Changes"></section>
<span class="sr-only" role="status" id="copied"></span>
</section>
<dialog class="split-dialog" id="ask" aria-labelledby="ask-h" aria-describedby="ask-p">
<h3 id="ask-h"></h3>
<p id="ask-p"></p>
<form method="dialog">
<button class="btn ghost" id="stay" type="submit" value="cancel" autofocus>Cancel</button>
<button class="btn primary" id="go" type="submit"></button>
</form>
</dialog>
</div>`;

const MISSING = `<div class="wrap narrow missing">
<h1>Page not found</h1>
<p>There is no page at this address. <a href="/">Go to Usage limits</a></p>
</div>`;

/** `copies`: what the page may call this login's copies in the browser's store. Only Spend by project asks for it. */
export function page(token: string, view: View = "usage", copies = "") {
  const name = PAGES.find((p) => p.view === view)?.title;
  const title = view === "usage" ? "Tokenlayer" : `${name ?? "Page not found"} – Tokenlayer`;
  if (view === "routing") return shell(token, view, title, ROUTING, ["/route.js"]);
  if (view === "missing") return shell(token, view, title, MISSING, []);
  if (view === "spend") return shell(token, view, title, SPEND, ["/months.js", "/spend.js"], copies);
  if (view === "agents") return shell(token, view, title, AGENTS, ["/months.js", "/agents.js"]);
  return shell(token, view, title, USAGE, ["/months.js", "/limits.js"]);
}
