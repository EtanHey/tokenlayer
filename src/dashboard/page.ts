export function page(token: string) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="csrf-token" content="${token}">
<title>Tokenlayer</title>
<link rel="stylesheet" href="/app.css">
</head>
<body>
<div class="app" id="app">
<aside class="side">
<div class="brand"><svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true"><rect x="2" y="12" width="4" height="8" rx="1.5" fill="currentColor"/><rect x="9" y="7" width="4" height="13" rx="1.5" fill="currentColor"/><rect x="16" y="2" width="4" height="18" rx="1.5" fill="currentColor" opacity=".45"/></svg><span class="label">Tokenlayer</span></div>
<nav class="nav" aria-label="Sections">
<a href="#limits" data-view="usage" title="Usage limits"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M2.5 11a5.5 5.5 0 1 1 11 0"/><path d="M8 11l2.6-3.4"/></svg><span class="label">Usage limits</span></a>
<a href="#agents" data-view="usage" title="Agents per Mac"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="12" height="8" rx="1.5"/><path d="M5.5 13.5h5" stroke-linecap="round"/></svg><span class="label">Agents per Mac</span></a>
<a href="#spend" data-view="usage" title="Spend by project"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M2 4.5c0-.6.4-1 1-1h3l1.5 1.5H13c.6 0 1 .4 1 1V12c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1z"/></svg><span class="label">Spend by project</span></a>
<a href="#controls" data-view="controls" title="Routing"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M3 4.5h6M12 4.5h1M3 11.5h1M7 11.5h6"/><circle cx="10.5" cy="4.5" r="1.5"/><circle cx="5.5" cy="11.5" r="1.5"/></svg><span class="label">Routing</span></a>
</nav>
<button class="rail-toggle" type="button" id="rail-toggle" aria-label="Collapse the sidebar" aria-expanded="true"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5"/></svg></button>
<div class="side-foot label">Times are Israel time.</div>
</aside>
<main>
<div id="usage-view" class="wrap">
<header class="top">
<h1>Usage limits</h1>
<span class="meta" id="top-meta">Reading…</span>
<div class="actions"><button class="btn primary" type="button" id="refresh-now"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M13.5 8A5.5 5.5 0 1 1 11.8 4"/><path d="M12.5 1.8v2.6H9.9"/></svg>Refresh all</button></div>
</header>
<p class="load-status" id="load-status" role="status" hidden></p>
<div class="tabs" role="tablist" aria-label="Labs" id="provider-tabs"></div>
<div class="controls">
<div class="seg" role="group" aria-label="Chart shows" id="show-mode"><button type="button" data-mode="remaining" aria-pressed="true">Remaining</button><button type="button" data-mode="drain" aria-pressed="false">Drain rate</button></div>
<span class="ctl-label">Burn rate</span>
<div class="seg" role="group" aria-label="Burn rate window" id="burn-window"><button type="button" data-window="1h" aria-pressed="false">1h</button><button type="button" data-window="3h" aria-pressed="true">3h</button><button type="button" data-window="6h" aria-pressed="false">6h</button></div>
<label class="ctl-label" for="future">Future usage</label>
<select id="future" class="pick"><option>Same as now</option></select>
<button class="btn ghost" type="button" id="jump-accounts">Accounts</button>
<div class="range"><span id="range"></span><button class="icon-btn" type="button" id="range-prev" aria-label="One week earlier"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5"/></svg></button><button class="btn" type="button" id="range-today">Today</button><button class="icon-btn" type="button" id="range-next" aria-label="One week later"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 3.5 4.5 4.5L6 12.5"/></svg></button></div>
</div>
<section id="limits" aria-label="Usage limits per lab"></section>
<section id="accounts-list" aria-label="Accounts">
<div class="list-filter"><label class="search"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/></svg><input id="acct-search" type="search" placeholder="Search by account name" autocomplete="off"></label><select id="acct-sort" class="pick" aria-label="Sort accounts"><option value="default">Default</option><option value="left">Least left first</option><option value="reset">Soonest reset first</option><option value="runway">Shortest runway first</option></select></div>
<div id="acct-groups"></div>
</section>
<div class="lower">
<section id="agents" class="card panel" aria-labelledby="agents-h">
<div class="panel-head"><h2 id="agents-h">Agents working now</h2><span class="read" id="agents-read"></span></div>
<p class="panel-sub">An agent is one Claude, Codex or T3 conversation. Bars: agents per hour, last 7 days.</p>
<div id="macs"></div>
</section>
<section id="spend" class="card panel" aria-labelledby="spend-h">
<div class="panel-head"><h2 id="spend-h">Spend by project</h2><span class="read" id="spend-read"></span></div>
<p class="panel-sub" id="spend-sub">Tokens per project this week.</p>
<div id="spend-rows"></div>
</section>
</div>
</div>
<div id="controls" class="controls-view" hidden>
<header class="controls-head">
<h1>Routing</h1>
<p>Fable routing, reset inventory and the usage the hub can see.</p>
<p id="mismatch" role="alert"></p>
<span id="mode">Loading current routing…</span>
</header>
<section id="all-tools" aria-labelledby="all-tools-title">
<h2 id="all-tools-title">All tools</h2>
<p id="tools-source" class="muted">Loading every tool's usage…</p>
<ul id="tools" class="tools"></ul>
<small>Claude: hub readback and hub traffic only. Codex, Cursor, Antigravity, Kiro: the M4's usage.json.
Times are Israel time, zone shown (IST/IDT).</small>
</section>
<section>
<h2>Fable split</h2>
<p>Changes apply to hub routing. Catalogs and priorities below are read back from the management API.</p>
<p id="applied">Fable split: UNKNOWN</p>
<p id="applied-reason"></p>
<p id="arrangement"></p>
<form id="switch">
<input type="hidden" name="mode" value="off">
<button id="toggle" type="submit" aria-pressed="false">Turn Fable split ON</button>
<label>Fable account <select name="account" class="account">
</select>
</label>
<details><summary>Advanced</summary>
<label>
<input type="checkbox" name="strict"> Reserve Fable account for Fable
(other models use the other account)</label>
<label>
Cap policy <select name="spillover"><option value="auto">Automatic: wait while resets remain</option>
<option value="false">Always wait</option><option value="true">Always spill</option></select></label>
<label><input type="checkbox" id="non-fable-spill" name="nonFableSpill" checked>
Non-Fable spills to the Fable account when the other account is capped</label>
<label><input type="checkbox" name="allowNonFableOnFableAccount">
Allow non-Fable on the Fable account (override its reserve)</label>
</details>
</form>
</section>

<p role="status" id="notice">
</p>
<aside id="recommendation" aria-label="Reset hint">
</aside>
<section>
<h2>Reset guidance</h2>
<p>
<a href="https://claude.ai/settings/usage" target="_blank" rel="noopener">Open Claude Settings → Usage</a>
</p>
<p>A reset refunds Fable usage only.
Report a press after you do it in Claude.
Recovery clears proxy cooldowns; it does not reset Anthropic entitlement.</p>
<form id="pressed">
<label>Account <select name="account" class="account">
</select>
</label>
<input type="hidden" name="opId">
<button type="button" id="retry" hidden>Retry same op</button>
<p id="reset-facts">Select an account to see its reset facts.</p>
<button>I pressed it — recover proxy and subtract one reset</button>
</form>
<pre id="recovery">
</pre>
<h2>Reset counts</h2>
<form id="counts">
<label>Account <select name="account" class="account">
</select>
</label>
<label>Resets left <input type="number" name="left" min="0" max="3" required>
</label>
<label>
<input type="checkbox" name="confirmed" required> I checked this count in Claude</label>
<button>Save confirmed count</button>
</form>
<pre id="inventory">
</pre>
</section>
<div id="accounts" class="grid"></div>
<section>
<h2>Last 48 hours</h2>
<p id="freshness">
</p>
<div id="chart">
</div>
<p id="errors">
</p>
<small>Each account / model has separate request and token series. Hub telemetry only.</small>
</section>
<section>
<h2>Per-thread consumption</h2>
<label>Window <select id="session-window"><option value="3h">3 hours</option>
<option value="24h">24 hours</option></select></label>
<div id="sessions"></div>
</section>
<section>
<h2>What changed</h2>
<p>count unknown: waiting; confirm your reset count to allow spill</p>
<p>Before today, when one account used up its Fable allowance, the proxy wrongly paused that whole account,
 and with your other account already used up, every Claude request on both Macs would have failed.
 Now only Fable pauses on that account; Opus, Sonnet and Haiku keep working.</p>
<p>The old proxy key had been printed into an agent's log, so anyone who could read that log could have used
 your Claude accounts through the proxy; it has now been switched off. It had to wait only until every running
 app had moved to the new key, and the logs showed they all moved within seconds, so there was no need to
 wait for Thursday.</p>
</section>
<section>
<h2>Coverage</h2>
<ul id="coverage">
</ul>
</section>
<section>
<h2>Event log</h2>
<p>Last 50 durable events</p>
<div id="events">
</div>
</section>
</div>
</main>
</div>
<script src="/app.js" defer>
</script>
<script src="/overview.js" defer>
</script>
</body>
</html>`;
}
