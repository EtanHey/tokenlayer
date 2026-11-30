// Tokenlayer's top band: the Claude pool, one card per Claude account, one per other provider, agents per Mac and
// spend by project. Reads GET /api/overview and GET /api/vendors only; it never calls a write endpoint.
// The model functions (no DOM) are on globalThis.TL so tests/dashboard/overview-ui.test.ts can run them in a vm.
(function tokenlayerOverview(root) {
  "use strict";
  const H = 3600e3, D = 24 * H, MIN = 60e3;

  // ---------- Israel time ----------
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", weekday: "short", day: "numeric",
    month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  function il(t) {
    const o = {};
    for (const p of parts.formatToParts(new Date(t))) o[p.type] = p.value;
    return { wd: o.weekday, d: Number(o.day), mon: o.month, h: Number(o.hour), mi: Number(o.minute), s: Number(o.second) };
  }
  const pad = (n) => String(n).padStart(2, "0");
  const hm = (t) => { const p = il(t); return pad(p.h) + ":" + pad(p.mi); };
  const dayHm = (t) => il(t).wd + " " + hm(t);
  const dayDate = (t) => { const p = il(t); return p.wd + " " + p.d + " " + p.mon; };
  const fullDay = (t) => { const p = il(t); return `${p.wd} ${p.d} ${p.mon}, ${hm(t)}`; };
  /** Israel midnight at or before t. */
  const midnight = (t) => { const p = il(t); return t - ((p.h * 60 + p.mi) * 60 + p.s) * 1000 - (t % 1000); };
  /** "40 min", "5 h 10 min", "4 d 12 h" (the server's duration()). */
  function span(ms) {
    const m = Math.max(0, Math.round(ms / MIN));
    if (m < 60) return m + " min";
    const h = Math.floor(m / 60), rest = m % 60;
    if (h < 48) return rest && h < 10 ? `${h} h ${rest} min` : `${h} h`;
    const d = Math.floor(h / 24), hr = h % 24;
    return hr ? `${d} d ${hr} h` : `${d} d`;
  }
  const ms = (v) => (v === null || v === undefined || v === "" ? NaN : Date.parse(v));
  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const r0 = (n) => Math.round(n);
  const r1 = (n) => Math.round(n * 10) / 10;

  // ---------- series (all values are % USED; the page flips to % left for display) ----------
  /** Recorded line from hour-end history rows: flat while nothing was read, a vertical drop at each reset. */
  function recorded(rows, key, m) {
    const pts = [], steps = [], outs = [];
    let prev = null;
    for (const r of rows) {
      const v = r[key];
      if (v === null || v === undefined) continue;
      const t = ms(r.read_at), hour = ms(r.hour);
      if (!Number.isFinite(t)) continue;
      if (prev) {
        const z = ms(prev.reset_at);
        if (r.reset_at !== prev.reset_at && Number.isFinite(z) && z > prev.t && z <= t) {
          pts.push({ t: z, v: prev.v }, { t: z, v: 0 });
          steps.push({ t: z, gain: prev.v });
          prev = { t: z, v: 0, reset_at: r.reset_at };
        }
        // No reading between two hours means nothing went through the account: hold, then rise within the read hour.
        if (Number.isFinite(hour) && hour > prev.t) pts.push({ t: hour, v: prev.v });
      }
      pts.push({ t, v });
      if (v >= 100 && (!prev || prev.v < 100)) outs.push({ t });
      prev = { t, v, reset_at: r.reset_at };
    }
    const obs = ms(m && m.observed_at);
    if (m && m.pct !== null && Number.isFinite(obs) && (!prev || obs > prev.t)) {
      if (prev && m.pct < prev.v && Number.isFinite(ms(prev.reset_at)) && ms(prev.reset_at) <= obs) {
        const z = ms(prev.reset_at);
        pts.push({ t: z, v: prev.v }, { t: z, v: 0 });
        steps.push({ t: z, gain: prev.v });
      }
      pts.push({ t: obs, v: m.pct });
      if (m.pct >= 100 && (!prev || prev.v < 100)) outs.push({ t: obs });
    }
    return { pts, steps, outs };
  }

  /** The dashed line: a straight line at `perHour` from `start`, full at 100% used, back to 0 at each reset. */
  function projection(start, perHour, resetAt, T1) {
    if (!start || perHour === null || perHour === undefined || !Number.isFinite(perHour)) return null;
    const pts = [{ t: start.t, v: start.v }], resets = [];
    let t = start.t, v = start.v, z = resetAt, empty = null;
    for (let guard = 0; guard < 8 && t < T1; guard++) {
      const end = Number.isFinite(z) && z > t ? Math.min(z, T1) : T1;
      if (perHour > 0 && v < 100) {
        const full = t + ((100 - v) / perHour) * H;
        if (full < end) {
          pts.push({ t: full, v: 100 });
          if (resets.length === 0 && empty === null) empty = { from: full, to: Number.isFinite(z) ? Math.min(z, T1) : T1 };
        }
      }
      const vEnd = Math.min(100, v + (perHour * (end - t)) / H);
      pts.push({ t: end, v: vEnd });
      if (end === z && z < T1) {
        resets.push({ t: z, gain: vEnd });
        pts.push({ t: z, v: 0 });
        t = z; v = 0; z = z + 7 * D;
      } else break;
    }
    return { pts, resets, empty };
  }

  /** Value at t. At a vertical (two points at one time) `side` picks before or after. Null outside the line. */
  function valueAt(pts, t, side) {
    if (!pts || !pts.length || t < pts[0].t || t > pts[pts.length - 1].t) return null;
    let lo = 0, hi = pts.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (pts[mid].t < t) lo = mid; else hi = mid; }
    const same = pts.filter((p) => p.t === t);
    if (same.length) return side === "after" ? same[same.length - 1].v : same[0].v;
    const p = pts[lo], q = pts[hi];
    return q.t === p.t ? q.v : p.v + ((q.v - p.v) * (t - p.t)) / (q.t - p.t);
  }

  /** Sum of several lines on the union of their times, keeping each vertical. Gaps where any line is missing. */
  function sumLines(lines) {
    const times = [...new Set(lines.flatMap((l) => l.map((p) => p.t)))].sort((a, b) => a - b);
    const out = [];
    for (const t of times) {
      const before = lines.map((l) => valueAt(l, t, "before")), after = lines.map((l) => valueAt(l, t, "after"));
      if (before.some((v) => v === null) || after.some((v) => v === null)) continue;
      out.push({ t, v: before.reduce((a, b) => a + b, 0), parts: before });
      const s = after.reduce((a, b) => a + b, 0);
      if (after.some((v, i) => v !== before[i])) out.push({ t, v: s, parts: after });
    }
    return out;
  }

  /** One Claude account: its recorded and projected lines, weekly and (when it has one) Fable. */
  function accountModel(acct, burn, rows, T1) {
    const mine = rows.filter((r) => r.credential === acct.credential).sort((a, b) => ms(a.read_at) - ms(b.read_at));
    const lines = [];
    for (const key of ["weekly", "fable"]) {
      const m = acct[key], b = burn && burn[key];
      if (!m) continue;
      const hasHistory = mine.some((r) => r[key === "weekly" ? "pct" : "fable_pct"] !== null && r[key === "weekly" ? "pct" : "fable_pct"] !== undefined);
      if (key === "fable" && m.pct === null && !hasHistory) continue;
      if (key === "fable" && acct.role !== "fable" && !hasHistory) continue;
      const rec = recorded(mine, key === "weekly" ? "pct" : "fable_pct", m);
      const last = rec.pts[rec.pts.length - 1] || null;
      const start = m.pct === null ? null : { t: ms(m.observed_at), v: m.pct };
      const reset = ms(m.reset_at);
      lines.push({ key, meter: m, burn: b || null, rec, last,
        proj: start && b ? projection(start, b.per_hour, reset, T1) : null,
        proj24: start && b && b.pace_24h ? projection(start, b.pace_24h.per_hour, reset, T1) : null });
    }
    return { acct, burn, lines };
  }

  /**
   * The pool: every Claude account added up, out of 100% per account. An account whose pace is unknown is held flat
   * (and said so); one with no reading since its reset is counted from zero at that reset (and said so).
   */
  function poolModel(models, now, T1) {
    const full = [], full24 = [], notes = [];
    let split = Infinity;
    for (const { acct, lines } of models) {
      const w = lines.find((l) => l.key === "weekly");
      if (!w) return null;
      const m = w.meter, reset = ms(m.reset_at);
      let rec = w.rec.pts.slice(), start;
      if (m.pct === null) {
        if (m.state !== "reset-since" || !Number.isFinite(reset)) return null;
        // Its reset passed after the last reading: it refilled then; nothing has been read since.
        const lastV = rec.length ? rec[rec.length - 1].v : 0;
        if (rec.length) rec.push({ t: reset, v: lastV });
        rec.push({ t: reset, v: 0 });
        start = { t: Math.max(reset, now), v: 0 };
        if (now > reset) rec.push({ t: now, v: 0 });
        notes.push(`${acct.label}: no reading since its reset, counted as full`);
      } else start = { t: ms(m.observed_at), v: m.pct };
      const known = w.burn && w.burn.per_hour !== null && w.burn.per_hour !== undefined;
      if (!known) notes.push(`${acct.label}'s pace unknown, held flat`);
      const nextReset = Number.isFinite(reset) && reset > start.t ? reset : reset + 7 * D;
      const p = projection(start, known ? w.burn.per_hour : 0, nextReset, T1);
      const k24 = w.burn && w.burn.pace_24h && w.burn.pace_24h.per_hour !== null;
      const p24 = projection(start, k24 ? w.burn.pace_24h.per_hour : known ? w.burn.per_hour : 0, nextReset, T1);
      split = Math.min(split, start.t);
      full.push(rec.concat(p.pts));
      full24.push(rec.concat(p24.pts));
    }
    if (!full.length) return null;
    const sum = sumLines(full), sum24 = sumLines(full24);
    const cap = 100 * models.length;
    const rec = sum.filter((p) => p.t <= split), proj = sum.filter((p) => p.t >= split);
    const proj24 = sum24.filter((p) => p.t >= split);
    const used = rec.length ? rec[rec.length - 1].v : null;
    const empty = proj.find((p) => p.t > now && p.v >= cap - 0.05);
    return { cap, rec, proj, proj24, used, split, notes, poolEmpty: empty ? empty.t : null,
      steps: models.flatMap((m) => m.lines.find((l) => l.key === "weekly")?.rec.steps ?? []) };
  }

  /** The four pool stats, in words. */
  function poolStats(models, pool, now, T1, windowLabel) {
    const firsts = models.map(({ acct, burn }) => ({ acct, at: ms(burn && burn.weekly && burn.weekly.run_out), reset: ms(acct.weekly.reset_at) }))
      .filter((x) => Number.isFinite(x.at)).sort((a, b) => a.at - b.at);
    const resets = models.map(({ acct, burn }) => ({ acct, at: ms(acct.weekly.reset_at), gain: burn?.weekly?.next_reset?.pct ?? null,
      projected: burn?.weekly?.next_reset?.projected ?? false })).filter((x) => Number.isFinite(x.at) && x.at > now)
      .sort((a, b) => a.at - b.at);
    const paces = models.map(({ acct, burn }) => ({ acct, per: burn?.weekly?.per_hour ?? null }));
    const known = paces.filter((p) => p.per !== null);
    const first = firsts[0], next = resets[0];
    return {
      poolEmpty: pool && pool.poolEmpty ? { value: dayHm(pool.poolEmpty), sub: `in ${span(pool.poolEmpty - now)}, ${windowLabel}` }
        : { value: "Not by " + dayDate(T1), sub: windowLabel },
      firstEmpty: first ? { value: dayHm(first.at), sub: `${first.acct.label}, ${span(first.reset - first.at)} before its reset` }
        : { value: "None before reset", sub: windowLabel },
      nextReset: next ? { gain: next.gain === null ? null : "+" + r0(next.gain) + "%", value: dayHm(next.at),
        sub: `${next.acct.label}, in ${span(next.at - now)}` + (next.gain !== null && !next.projected ? ", at today's level" : "") }
        : { gain: null, value: "Unknown", sub: "no reset time from the hub" },
      burn: known.length ? { value: r1(known.reduce((a, p) => a + p.per, 0)) + "%/h",
        sub: known.length === paces.length ? (paces.length === 1 ? "one account" : paces.length === 2 ? "both accounts together" : "all accounts together")
          : paces.filter((p) => p.per === null).map((p) => p.acct.label + "'s pace unknown").join(", ") }
        : { value: "Unknown", sub: "too few readings in the window" },
    };
  }

  // ---------- other providers ----------
  const VENDOR_IDS = [["codex", "Codex", "--codex"], ["cursor", "Cursor", "--cursor"],
    ["antigravity", "Gemini", "--gemini"], ["kiro", "Kiro", "--kiro"]];
  const VENDOR_NAMES = { codex: "Codex", cursor: "Cursor", antigravity: "Gemini (Antigravity)", kiro: "Kiro" };
  /** GET /api/tools rows (today's live source, read over ssh from the M4) in /api/vendors' documented shape. */
  function vendorsFromTools(data, now) {
    const vendors = {};
    for (const [id] of VENDOR_IDS) {
      const r = (data.rows || []).find((x) => x.tool === id);
      const why = r && r.why ? r.why : r ? null : "Not in the M4's usage file";
      vendors[id] = { name: VENDOR_NAMES[id], pct: r ? r.pct : null, window: r ? r.window : null,
        resets_at: r ? r.resets_at : null, observed_at: r ? r.observed_at : null,
        stale: !r || r.mark !== "OK", stale_reason: !r || r.mark !== "OK" ? plainWhy(why, r && r.pct) : null };
    }
    const gen = ms(data.m4 && data.m4.generated_at);
    return { observed_at: data.m4 ? data.m4.generated_at : null, file_age_s: Number.isFinite(gen) ? Math.max(0, (now - gen) / 1000) : null,
      vendors, source: "tools" };
  }
  function plainWhy(why, pct) {
    if (!why) return pct === null || pct === undefined ? "No usage reading available" : "Reading may be out of date";
    if (/usage unavailable|no reading/i.test(why)) return "No usage reading available";
    return why.charAt(0).toUpperCase() + why.slice(1);
  }
  const windowWords = (w) => w === "7d" || w === "weekly" ? "this week" : w === "monthly" || w === "30d" ? "this month"
    : w === "daily" || w === "1d" || w === "24h" ? "today" : w === "5h" ? "in this 5-hour window" : "in this window";


  /** Drain per hour: the points the line rose within each hour (a reset's drop is not drain). */
  function drain(pts, from, to) {
    const out = [];
    if (!pts || pts.length < 2) return out;
    const start = Math.max(from, Math.ceil(pts[0].t / H) * H), end = Math.min(to, pts[pts.length - 1].t);
    for (let h = start; h + H <= end + 1; h += H) {
      const inside = pts.filter((p) => p.t > h && p.t < h + H);
      const seq = [{ v: valueAt(pts, h, "after") }, ...inside, { v: valueAt(pts, h + H, "before") }];
      let up = 0;
      for (let i = 1; i < seq.length; i++) if (seq[i].v !== null && seq[i - 1].v !== null && seq[i].v > seq[i - 1].v) up += seq[i].v - seq[i - 1].v;
      out.push({ t: h + H / 2, v: r1(up) });
    }
    return out;
  }

  /** Runway: how long this meter lasts at its pace, through its resets, up to `horizonDays`. */
  function runway(m, b, now, horizonDays = 14) {
    if (!m || m.pct === null) return { value: m && m.state === "reset-since" ? "No reading" : "Unknown", sub: m && m.state === "reset-since" ? "none since its reset" : "no reading" };
    const reset = ms(m.reset_at);
    const sub = Number.isFinite(reset) ? "Resets " + dayHm(reset) : "Reset time unknown";
    if (!b || b.per_hour === null || b.per_hour === undefined) return { value: "Pace unknown", sub };
    const p = projection({ t: ms(m.observed_at), v: m.pct }, b.per_hour, reset, now + horizonDays * D);
    const empty = p.pts.find((q) => q.v >= 100 && q.t >= now);
    return empty ? { value: empty.t <= now ? "Empty now" : span(empty.t - now), sub, at: empty.t }
      : { value: `Over ${horizonDays} days`, sub, at: Infinity };
  }

  root.TL = { il, hm, dayHm, dayDate, fullDay, midnight, span, esc, recorded, projection, valueAt, sumLines,
    accountModel, poolModel, poolStats, vendorsFromTools, windowWords, drain, runway };

  if (typeof document === "undefined" || !document.getElementById || !document.getElementById("usage-view")) return;

  // =====================================================================================================
  // DOM
  // =====================================================================================================
  const $ = (id) => document.getElementById(id);
  const NS = "http://www.w3.org/2000/svg";
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
  function svgEl(name, attrs, parent) {
    const n = document.createElementNS(NS, name);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  }
  const ICON = {
    warn: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.2 14.2 13H1.8z"/><path d="M8 6.6v2.9"/><path d="M8 11.4v.1"/></svg>',
    clock: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.8V8l2.2 1.4"/></svg>',
    up: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 10 4-4 4 4"/></svg>',
  };
  const LABS = [["claude", "Claude", "--claude"], ["codex", "Codex", "--codex"], ["cursor", "Cursor", "--cursor"],
    ["antigravity", "Gemini", "--gemini"], ["kiro", "Kiro", "--kiro"]];
  const ui = { data: null, vendors: null, mode: "remaining", window: "3h", lab: "all", offset: 0, charts: [], loading: false,
    collapsed: {}, search: "", sort: "default" };
  const wlabel = () => ui.window.replace("h", " h");
  const paceWords = () => `at the last ${wlabel()} pace`;
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

  function range(now) {
    const T0 = midnight(now - 8 * D + H) + ui.offset * D;
    return { now, T0, T1: midnight(T0 + 15 * D + 2 * H) };
  }

  // ---------- the lab card's chart ----------
  function drawChart(wrap, cfg) {
    const svg = wrap.querySelector("svg.chart"), tip = wrap.querySelector(".tip");
    const W = svg.clientWidth, Hh = svg.clientHeight;
    if (!W) return;
    const drainMode = ui.mode === "drain";
    const series = drainMode ? cfg.drain : cfg.remaining;
    const cap = drainMode ? cfg.drainCap : cfg.cap;
    const m = { l: 50, r: 16, t: 30, b: 30 };
    const x = (t) => m.l + ((t - cfg.T0) / (cfg.T1 - cfg.T0)) * (W - m.l - m.r);
    const y = (v) => m.t + (1 - v / cap) * (Hh - m.t - m.b);
    svg.setAttribute("viewBox", `0 0 ${W} ${Hh}`);
    svg.replaceChildren();
    const color = css(cfg.color), surface = css("--card");
    const clip = svgEl("clipPath", { id: "clip-" + cfg.id }, svgEl("defs", {}, svg));
    svgEl("rect", { x: m.l, y: 0, width: Math.max(0, W - m.l - m.r), height: Hh }, clip);
    const defs = svg.querySelector("defs");
    for (const [id, a, b] of [[`g-${cfg.id}`, 0.24, 0.02], [`gp-${cfg.id}`, 0.1, 0]]) {
      const g = svgEl("linearGradient", { id, x1: 0, x2: 0, y1: 0, y2: 1 }, defs);
      svgEl("stop", { offset: "0", "stop-color": color, "stop-opacity": a }, g);
      svgEl("stop", { offset: "1", "stop-color": color, "stop-opacity": b }, g);
    }
    const axis = svgEl("g", { class: "axis" }, svg);
    const unit = drainMode ? "%/h" : "%";
    for (const v of [0, cap / 2, cap]) {
      svgEl("line", { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), stroke: css("--grid"), "stroke-width": 1, "shape-rendering": "crispEdges" }, axis);
      svgEl("text", { x: m.l - 10, y: y(v) + 4, "text-anchor": "end" }, axis).textContent = r1(v) + unit;
    }
    for (let t = midnight(cfg.T0 + 2 * H); t < cfg.T1 - 6 * H; t = midnight(t + D + 2 * H)) {
      const p = il(t + 12 * H), cx = x(t + 12 * H);
      if (cx < m.l + 14) continue;
      svgEl("text", { x: cx, y: Hh - m.b + 20, "text-anchor": "middle", class: "tick" }, axis).textContent = `${p.wd} ${p.d}`;
    }
    const plot = svgEl("g", { "clip-path": `url(#clip-${cfg.id})` }, svg);
    const line = (pts) => pts.map((p, i) => (i ? "L" : "M") + x(p.t).toFixed(1) + " " + y(p.v).toFixed(1)).join("");
    const area = (pts) => pts.length ? line(pts) + `L${x(pts[pts.length - 1].t).toFixed(1)} ${y(0)}L${x(pts[0].t).toFixed(1)} ${y(0)}Z` : "";
    if (series.proj.length) svgEl("path", { d: area(series.proj), fill: `url(#gp-${cfg.id})` }, plot);
    if (series.rec.length) svgEl("path", { d: area(series.rec), fill: `url(#g-${cfg.id})` }, plot);
    if (series.rec.length) svgEl("path", { d: line(series.rec), fill: "none", stroke: color, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }, plot);
    if (series.proj.length) svgEl("path", { d: line(series.proj), fill: "none", stroke: color, "stroke-width": 2, "stroke-dasharray": "5 5", "stroke-linejoin": "round" }, plot);

    if (cfg.now >= cfg.T0 && cfg.now <= cfg.T1) {
      svgEl("line", { x1: x(cfg.now), x2: x(cfg.now), y1: m.t - 10, y2: y(0), stroke: "rgba(255,255,255,0.24)", "stroke-width": 1, "shape-rendering": "crispEdges" }, svg);
      svgEl("text", { x: x(cfg.now), y: m.t - 15, "text-anchor": "middle" }, svg).textContent = "Now";
    }
    // Every account reset is a step, labelled with what it gives back.
    if (!drainMode) {
      const placed = [];
      for (const st of cfg.steps) {
        const px = x(st.t);
        if (px < m.l || px > W - m.r - 20 || st.gain < 0.5) continue;
        const crowd = placed.filter((q) => Math.abs(q - px) < 40).length;
        placed.push(px);
        svgEl("text", { x: px + 5, y: y(cap) - 7 + crowd * 14 }, svg).textContent = "+" + r0(st.gain) + "%";
      }
    }
    const last = series.rec[series.rec.length - 1];
    if (last && last.t >= cfg.T0 && last.t <= cfg.T1)
      svgEl("circle", { cx: x(last.t), cy: y(last.v), r: 4, fill: color, stroke: surface, "stroke-width": 2 }, svg);
    if (cfg.note) {
      svgEl("text", { x: (m.l + W - m.r) / 2, y: y(cap * 0.72) + 4, "text-anchor": "middle", class: "note" }, svg).textContent = cfg.note;
    }

    // hover: a point on the line and one line of text, as the reference ("Thu 3:00 AM · 582% left · projected")
    const cross = svgEl("line", { y1: m.t - 4, y2: y(0), stroke: "rgba(255,255,255,0.3)", "stroke-width": 1, opacity: 0, "shape-rendering": "crispEdges" }, svg);
    const pin = svgEl("circle", { r: 4, fill: color, stroke: surface, "stroke-width": 2, opacity: 0 }, svg);
    const hit = svgEl("rect", { x: m.l, y: 0, width: Math.max(0, W - m.l - m.r), height: Hh - m.b, fill: "transparent" }, svg);
    hit.addEventListener("pointermove", (e) => {
      const r = svg.getBoundingClientRect(), px = e.clientX - r.left;
      const t = cfg.T0 + ((px - m.l) / (W - m.l - m.r)) * (cfg.T1 - cfg.T0);
      const past = series.rec.length && t <= series.rec[series.rec.length - 1].t;
      const v = past ? valueAt(series.rec, t, "after") : valueAt(series.proj, t, "after");
      if (v === null) { tip.classList.remove("on"); cross.setAttribute("opacity", 0); pin.setAttribute("opacity", 0); return; }
      const word = drainMode ? "%/h drain" : "% left";
      let text = `${dayHm(t)} · ${r0(v * 10) / 10 === r0(v) ? r0(v) : r1(v)}${word}`;
      if (!past) {
        text += " · projected";
        const alt = drainMode ? cfg.drain.proj24 : cfg.remaining.proj24;
        const v24 = alt && alt.length ? valueAt(alt, t, "after") : null;
        if (v24 !== null) text += ` · ${drainMode ? r1(v24) : r0(v24)}${drainMode ? "%/h" : "%"} at the 24 h pace`;
      }
      tip.textContent = text;
      cross.setAttribute("x1", px); cross.setAttribute("x2", px); cross.setAttribute("opacity", 1);
      pin.setAttribute("cx", px); pin.setAttribute("cy", y(v)); pin.setAttribute("opacity", 1);
      const left = px + 12 + tip.offsetWidth > W ? px - 12 - tip.offsetWidth : px + 12;
      tip.style.left = left + "px";
      tip.style.top = Math.max(0, y(v) - 30) + "px";
      tip.classList.add("on");
    });
    hit.addEventListener("pointerleave", () => { tip.classList.remove("on"); cross.setAttribute("opacity", 0); pin.setAttribute("opacity", 0); });
  }

  // ---------- lab models ----------
  const toLeft = (pts, cap) => pts.map((p) => ({ t: p.t, v: cap - p.v }));
  function claudeLab(data, rng) {
    const accounts = Array.isArray(data.accounts) ? data.accounts : null;
    if (!accounts) return { id: "claude", name: "Claude", count: 0, error: "The hub did not answer, so there are no Claude readings. Refresh to try again." };
    const burn = Array.isArray(data.burn) ? data.burn : [];
    const rows = Array.isArray(data.history) ? data.history : [];
    const models = accounts.map((a) => accountModel(a, burn.find((b) => b.credential === a.credential), rows, rng.T1));
    const pool = models.length ? poolModel(models, rng.now, rng.T1) : null;
    const lab = { id: "claude", name: "Claude", count: accounts.length, models, pool, cap: 100 * accounts.length };
    if (!pool) return { ...lab, error: "The pool needs a weekly reading from every account; one is missing." };
    const st = poolStats(models, pool, rng.now, rng.T1, paceWords());
    const steps = [...pool.steps];
    for (const { lines } of models) {
      const w = lines.find((l) => l.key === "weekly");
      const known = w.burn && w.burn.per_hour !== null;
      const start = w.meter.pct === null ? null : { t: ms(w.meter.observed_at), v: w.meter.pct };
      const p = start && projection(start, known ? w.burn.per_hour : 0, ms(w.meter.reset_at), rng.T1);
      if (p) steps.push(...p.resets);
    }
    const recUsed = pool.rec.map(({ t, v }) => ({ t, v })), projUsed = pool.proj.map(({ t, v }) => ({ t, v }));
    const d24 = drain(pool.proj24, pool.split, rng.T1);
    const dRec = drain(recUsed, rng.T0, pool.split), dProj = drain(projUsed, pool.split, rng.T1);
    const freshest = Math.max(...accounts.map((a) => ms(a.read_at)).filter(Number.isFinite));
    return { ...lab, used: pool.used, st, steps, notes: pool.notes, read: freshest, stale: accounts.some((a) => a.stale),
      chart: { remaining: { rec: toLeft(recUsed, lab.cap), proj: toLeft(projUsed, lab.cap), proj24: toLeft(pool.proj24, lab.cap) },
        drain: { rec: dRec, proj: dProj, proj24: d24 },
        drainCap: Math.max(2, Math.ceil(Math.max(0, ...dRec.map((p) => p.v), ...dProj.map((p) => p.v)) / 2) * 2) } };
  }
  function vendorLab(id, name, v, rng) {
    const r = v && !v.error ? v.vendors[id] : null;
    const reading = r && r.pct !== null && r.pct !== undefined;
    const obs = ms(r && r.observed_at), reset = ms(r && r.resets_at);
    const why = !r ? "No reading: the M4's numbers did not arrive" : r.stale ? (r.stale_reason || "Reading may be out of date") : null;
    const at = Number.isFinite(obs) ? obs : rng.now;
    return { id, name, count: 1, cap: 100, used: reading ? r.pct : null, window: r && r.window, read: obs, stale: !!why, why,
      st: {
        poolEmpty: { value: "Unknown", sub: null },
        firstEmpty: { value: "Unknown", sub: null },
        nextReset: Number.isFinite(reset) ? { gain: reading ? "+" + r0(r.pct) + "%" : null, value: dayHm(reset),
          sub: reset > rng.now ? `in ${span(reset - rng.now)}${reading ? ", at today's level" : ""}` : "passed" }
          : { gain: null, value: "Unknown", sub: "no reset time" },
        burn: { value: "Unknown", sub: null },
      },
      steps: reading && Number.isFinite(reset) && reset > at ? [{ t: reset, gain: r.pct }] : [],
      chart: { remaining: { rec: reading ? [{ t: at, v: 100 - r.pct }] : [], proj: [], proj24: [] }, drain: { rec: [], proj: [], proj24: [] }, drainCap: 2 },
      noChart: !reading,
      note: reading ? `Only the current reading: tokenlayer keeps no ${name} history yet, so there is no pace to project` : why };
  }

  // ---------- render: lab cards ----------
  const stat = (label, value, sub) => `<div><dt>${esc(label)}</dt><dd>${value}</dd>${sub ? `<dd class="sub">${esc(sub)}</dd>` : ""}</div>`;
  function readNote(at, stale, words) {
    if (stale) return `<span class="read stale">${ICON.clock}${esc(words)}</span>`;
    return `<span class="read">read ${Number.isFinite(at) ? esc(hm(at)) : "time unknown"}</span>`;
  }
  function labCard(lab, rng) {
    const card = document.createElement("article");
    card.className = "card lab" + (lab.stale && lab.used === null ? " stale" : "");
    card.dataset.lab = lab.id;
    card.style.setProperty("--accent", `var(--${lab.id === "antigravity" ? "gemini" : lab.id})`);
    const head = `<div class="lab-head"><span class="dot"></span><h2>${esc(lab.name)}</h2><span class="count">${plural(lab.count, "account")}</span>
      ${lab.error ? "" : readNote(lab.read, lab.stale && lab.id !== "claude", lab.why || "")}</div>`;
    if (lab.error) { card.innerHTML = head + `<p class="problem">${esc(lab.error)}</p>`; return card; }
    const left = lab.used === null ? null : lab.cap - lab.used;
    const figure = left === null ? `<div class="figure"><span class="big none">No reading</span></div>`
      : `<div class="figure"><span class="big">${r0(left)}%</span><span class="of">of ${lab.cap}%</span></div>`;
    const st = lab.st;
    card.innerHTML = head + `
      <div class="lab-top">${figure}
        <dl class="stats">
          ${stat("Pool empty", esc(st.poolEmpty.value), st.poolEmpty.sub)}
          ${stat("First empty", esc(st.firstEmpty.value), st.firstEmpty.sub)}
          ${stat("Next reset", (st.nextReset.gain ? `<b class="gain">${esc(st.nextReset.gain)}</b> ` : "") + esc(st.nextReset.value), st.nextReset.sub)}
          ${stat(`Burn, last ${wlabel()}`, esc(st.burn.value), st.burn.sub)}
        </dl>
      </div>
      ${lab.notes && lab.notes.length ? `<p class="lab-note">${esc(lab.notes.join("; "))}.</p>` : ""}
      ${lab.noChart ? "" : `<div class="chart-wrap"><svg class="chart" role="img" aria-label="${esc(lab.name)}: pool percent left, recorded and projected"></svg><div class="tip" role="status"></div></div>
      <div class="legend"><span class="name">Pool</span>
        <span class="k"><svg width="16" height="4" aria-hidden="true"><line x1="0" y1="2" x2="16" y2="2" stroke="var(--accent)" stroke-width="2"/></svg>Recorded</span>
        <span class="k"><svg width="16" height="4" aria-hidden="true"><line x1="0" y1="2" x2="16" y2="2" stroke="var(--accent)" stroke-width="2" stroke-dasharray="4 3"/></svg>Projected</span></div>`}`;
    const cfg = { id: lab.id, color: `--${lab.id === "antigravity" ? "gemini" : lab.id}`, T0: rng.T0, T1: rng.T1, now: rng.now, cap: lab.cap,
      steps: lab.steps, remaining: lab.chart.remaining, drain: lab.chart.drain, drainCap: lab.chart.drainCap, note: lab.note };
    if (!lab.noChart) ui.charts.push({ wrap: card.querySelector(".chart-wrap"), cfg });
    return card;
  }

  // ---------- render: account list ----------
  function limitCell(m, now, reset) {
    if (!m || m.pct === null) return `<div class="cell"><div class="cell-top"><b class="quiet">No reading</b></div><div class="cell-sub">${esc(m && m.state === "reset-since" ? "none since its reset" : "nothing read yet")}</div></div>`;
    const left = 100 - m.pct, z = ms(reset ?? m.reset_at);
    const until = Number.isFinite(z) && z > now ? "in " + span(z - now) : "";
    const foot = m.state === "stale" ? `<div class="cell-sub stale">${ICON.clock}read ${esc(span((m.age_s || 0) * 1000))} ago</div>`
      : `<div class="cell-sub">${Number.isFinite(z) ? esc(fullDay(z)) : "reset time unknown"}</div>`;
    return `<div class="cell"><div class="cell-top"><b>${r0(left)}%</b><span>${esc(until)}</span></div><div class="bar"><i data-w="${Math.max(0, Math.min(100, left))}"></i></div>${foot}</div>`;
  }
  const notReported = (words) => `<div class="cell"><div class="cell-top"><span class="quiet">${esc(words)}</span></div></div>`;
  function servesWords(acct, routing, accounts) {
    const fableAcct = accounts.find((a) => a.role === "fable");
    if (acct.role === "fable") return "Serves Fable only";
    if (acct.role === "other") return "Serves Opus, Sonnet and Haiku" + (fableAcct && routing && routing.spill ? `; moves to ${fableAcct.label} when out` : "");
    return "Serves all Claude models by priority";
  }
  function accountRows(lab, data, v, now) {
    if (lab.id === "claude") {
      if (lab.error || !lab.models) return [];
      return lab.models.map(({ acct, burn }) => {
        const rw = runway(acct.weekly, burn && burn.weekly, now);
        const read = ms(acct.read_at);
        return { name: acct.label, left: acct.weekly.pct === null ? Infinity : 100 - acct.weekly.pct, reset: ms(acct.weekly.reset_at), runway: rw.at ?? Infinity,
          html: `<div class="cred"><b>${esc(acct.label)}</b><span><i class="mini"></i>Claude · ${Number.isFinite(read) ? esc(span(now - read)) + " ago" : "never read"}</span><span class="serves">${esc(servesWords(acct, data.routing, data.accounts))}</span></div>` +
            limitCell(acct.weekly, now) + notReported("Not reported") +
            (acct.fable && (acct.fable.pct !== null || acct.role === "fable") ? limitCell(acct.fable, now) : notReported("Not on this account")) +
            `<div class="cell runway"><b>${esc(rw.value)}</b><div class="cell-sub">${esc(rw.sub)}</div></div>` };
      });
    }
    const r = v && !v.error ? v.vendors[lab.id] : null;
    const read = ms(r && r.observed_at);
    const m = r && r.pct !== null && r.pct !== undefined ? { pct: r.pct, reset_at: r.resets_at, state: r.stale ? "stale" : "fresh",
      age_s: Number.isFinite(read) ? (now - read) / 1000 : 0 } : { pct: null, state: "none" };
    const seven = !r || !r.window || r.window === "7d" || r.window === "weekly";
    return [{ name: lab.name, left: m.pct === null ? Infinity : 100 - m.pct, reset: ms(r && r.resets_at), runway: Infinity,
      html: `<div class="cred"><b>${esc(r ? r.name : lab.name)}</b><span><i class="mini"></i>${esc(lab.name)} · ${Number.isFinite(read) ? esc(span(now - read)) + " ago" : "never read"}</span>${lab.why ? `<span class="serves warn">${ICON.warn}${esc(lab.why)}</span>` : ""}</div>` +
        (seven ? limitCell(m, now) : notReported("No 7-day limit")) + (seven ? notReported("Not reported") : limitCell(m, now)) + notReported("Claude only") +
        `<div class="cell runway"><b class="quiet">Pace unknown</b><div class="cell-sub">${Number.isFinite(ms(r && r.resets_at)) ? "Resets " + esc(dayHm(ms(r.resets_at))) : "Reset time unknown"}</div></div>` }];
  }
  function renderAccountList(labs, data, v, now) {
    const host = $("acct-groups");
    host.replaceChildren();
    const q = ui.search.trim().toLowerCase();
    for (const lab of labs) {
      let rows = accountRows(lab, data, v, now).filter((r) => !q || r.name.toLowerCase().includes(q) || lab.name.toLowerCase().includes(q));
      if (q && !rows.length) continue;
      const by = { left: (a, b) => a.left - b.left, reset: (a, b) => (a.reset || Infinity) - (b.reset || Infinity), runway: (a, b) => a.runway - b.runway };
      if (by[ui.sort]) rows = rows.slice().sort(by[ui.sort]);
      const g = document.createElement("article");
      g.className = "card group";
      g.dataset.lab = lab.id;
      g.style.setProperty("--accent", `var(--${lab.id === "antigravity" ? "gemini" : lab.id})`);
      const left = lab.used === null || lab.used === undefined ? null : lab.cap - lab.used;
      const nr = lab.st && lab.st.nextReset;
      const collapsed = !!ui.collapsed[lab.id];
      g.innerHTML = `<div class="group-head"><span class="dot"></span><h3>${esc(lab.name)}</h3><span class="count">${lab.count}</span>
        <span class="pool-line">${left === null ? "No reading" : `<b>${r0(left)}%</b> of ${lab.cap}% pool`}</span>
        ${nr && nr.gain ? `<span class="pool-line">Next reset <b>${esc(nr.gain)}</b> · ${esc(nr.value)}</span>` : ""}
        <button class="collapse" type="button" aria-expanded="${!collapsed}">${collapsed ? "Expand" : "Collapse"}${ICON.up}</button></div>
        <div class="table"${collapsed ? " hidden" : ""}><div class="thead"><span>Account</span><span>7-day limit</span><span>5-hour limit</span><span>7-day Fable</span><span>Runway</span></div>
        ${rows.map((r) => `<div class="trow">${r.html}</div>`).join("") || `<p class="empty">No accounts read yet.</p>`}</div>`;
      g.querySelector(".collapse").addEventListener("click", () => { ui.collapsed[lab.id] = !collapsed; renderAccountList(labs, data, v, now); applyFilter(); });
      for (const i of g.querySelectorAll(".bar i")) i.style.width = i.dataset.w + "%";
      // On a phone the column header row is hidden, so each cell carries its column's name.
      const names = [...g.querySelectorAll(".thead span")].map((x) => x.textContent);
      for (const row of g.querySelectorAll(".trow")) [...row.children].forEach((cell, k) => { if (k) cell.dataset.label = names[k]; });
      host.appendChild(g);
    }
  }

  // ---------- render: tabs and filter ----------
  function renderTabs(labs) {
    const total = labs.reduce((n, l) => n + l.count, 0);
    const tabs = [["all", "All", total, null], ...labs.map((l) => [l.id, l.name, l.count, `--${l.id === "antigravity" ? "gemini" : l.id}`])];
    $("provider-tabs").replaceChildren(...tabs.map(([id, label, n, color]) => {
      const b = document.createElement("button");
      b.className = "tab"; b.type = "button"; b.setAttribute("role", "tab"); b.dataset.lab = id;
      b.setAttribute("aria-selected", String(ui.lab === id));
      b.innerHTML = (color ? `<span class="dot"></span>` : `<svg viewBox="0 0 16 16" aria-hidden="true" class="all"><rect x="2" y="2" width="5" height="5" rx="1.5"/><rect x="9" y="2" width="5" height="5" rx="1.5"/><rect x="2" y="9" width="5" height="5" rx="1.5"/><rect x="9" y="9" width="5" height="5" rx="1.5"/></svg>`) +
        `${esc(label)} <span class="n">${n}</span>`;
      if (color) b.querySelector(".dot").style.background = `var(${color})`;
      b.addEventListener("click", () => { ui.lab = id; renderTabs(labs); applyFilter(); });
      return b;
    }));
  }
  function applyFilter() {
    for (const el of document.querySelectorAll("#limits [data-lab], #acct-groups [data-lab]"))
      el.hidden = !(ui.lab === "all" || el.dataset.lab === ui.lab);
    redraw();
  }
  function redraw() {
    for (const entry of ui.charts) {
      if (entry.redraw) entry.redraw();
      else if (!entry.wrap.closest("[hidden]")) drawChart(entry.wrap, entry.cfg);
    }
  }

  // ---------- designed section: agents per Mac ----------
  function renderAgents(agents) {
    const host = $("macs");
    host.replaceChildren();
    if (!agents || agents.error) {
      $("agents-read").textContent = "";
      host.innerHTML = `<p class="empty">Session data did not arrive from ClickHouse. Refresh to try again.</p>`;
      return;
    }
    $("agents-read").textContent = "read " + hm(ms(agents.as_of));
    const max = Math.max(1, ...agents.macs.map((m) => m.peak));
    for (const mac of agents.macs) {
      const row = document.createElement("div");
      row.className = "mac";
      row.innerHTML = `
        <div>
          <h3>${esc(mac.name)} Mac</h3>
          <div class="nums">
            <div><b>${mac.running_now}</b><span>now</span></div>
            <div><b>${mac.last_hour}</b><span>last hour</span></div>
            <div><b>${mac.last_day}</b><span>last 24 h</span></div>
          </div>
        </div>
        <div class="bars-wrap"><svg class="bars" role="img" aria-label="${esc(mac.name)} Mac: agents per hour, last 7 days"></svg><div class="tip"></div></div>
        ${mac.stale ? `<p class="warn">${ICON.warn}${esc(mac.words)}</p>` : ""}`;
      host.appendChild(row);
      const svg = row.querySelector("svg"), tip = row.querySelector(".tip");
      const start = ms(mac.hours_start);
      const draw = () => {
        const W = svg.clientWidth, Hh = svg.clientHeight, top = 14, base = Hh - 18;
        if (!W) return;
        svg.setAttribute("viewBox", `0 0 ${W} ${Hh}`);
        svg.replaceChildren();
        const n = mac.hours.length, plot = W - 30, slot = plot / n;
        svgEl("line", { x1: 0, x2: plot, y1: base + 0.5, y2: base + 0.5, stroke: css("--grid") }, svg);
        svgEl("line", { x1: 0, x2: plot, y1: top + 0.5, y2: top + 0.5, stroke: css("--grid"), opacity: 0.6 }, svg);
        svgEl("text", { x: W - 26, y: top + 4 }, svg).textContent = max;
        svgEl("text", { x: W - 26, y: base + 4 }, svg).textContent = "0";
        let peakI = 0;
        mac.hours.forEach((a, i) => {
          if (a > mac.hours[peakI]) peakI = i;
          if (!a) return;
          const h = Math.max(1, (a / max) * (base - top));
          svgEl("rect", { x: i * slot + 0.5, y: base - h, width: Math.max(1, slot - 1), height: h, rx: Math.min(1, slot / 3),
            fill: i === n - 1 ? css("--ink") : "#6a6a6a" }, svg);
        });
        const peak = mac.hours[peakI];
        if (peak > max * 0.6) {
          const px = peakI * slot, right = px + slot + 5 + 110 < plot;
          svgEl("text", { x: right ? px + slot + 5 : px - 5, y: base - (peak / max) * (base - top) + 9, "text-anchor": right ? "start" : "end" }, svg)
            .textContent = `${peak} at ${dayHm(start + peakI * H)}`;
        }
        for (let t = midnight(start + D); t < start + n * H; t = midnight(t + D + 2 * H)) {
          const cx = ((t + 12 * H - start) / H) * slot;
          if (cx < 12 || cx > plot - 12) continue;
          svgEl("text", { x: cx, y: Hh - 2, "text-anchor": "middle" }, svg).textContent = il(t + 12 * H).wd;
        }
        const hit = svgEl("rect", { x: 0, y: 0, width: plot, height: base, fill: "transparent" }, svg);
        hit.addEventListener("pointermove", (e) => {
          const r = svg.getBoundingClientRect(), px = e.clientX - r.left;
          const i = Math.max(0, Math.min(n - 1, Math.floor(px / slot)));
          tip.textContent = `${dayHm(start + i * H)} · ${plural(mac.hours[i], "agent")}`;
          tip.style.left = (px + 12 + tip.offsetWidth > W ? px - 12 - tip.offsetWidth : px + 12) + "px";
          tip.style.top = "0px";
          tip.classList.add("on");
        });
        hit.addEventListener("pointerleave", () => tip.classList.remove("on"));
      };
      ui.charts.push({ redraw: draw });
    }
  }

  // ---------- designed section: spend by project ----------
  const SPECIAL = { "(other)": "Other folders", "(no folder recorded)": "No folder recorded", "(no session id)": "No session id" };
  const BILLION = 1e6 * 1e3; // written so the source-date audit doesn't read it as an epoch
  const tokens = (n) => (n >= BILLION ? (n / BILLION).toFixed(2) + " B" : n >= 1e6 ? r0(n / 1e6) + " M" : n >= 1e3 ? r0(n / 1e3) + " K" : String(n));
  function renderSpend(spend, now) {
    const host = $("spend-rows"), panel = $("spend");
    host.replaceChildren();
    if (!spend || spend.error) {
      $("spend-read").textContent = "";
      host.innerHTML = `<p class="empty">Spend did not arrive from ClickHouse. Refresh to try again.</p>`;
      return;
    }
    panel.classList.toggle("stale", spend.stale);
    $("spend-read").className = "read" + (spend.stale ? " stale" : "");
    $("spend-read").innerHTML = spend.stale ? ICON.clock + esc(spend.words) : "read " + esc(hm(now));
    const back = (["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(il(now).wd) + 7) % 7;
    const weekStart = midnight(now - back * D);
    $("spend-sub").textContent = `Tokens per project this week, since ${dayDate(weekStart)}: ${tokens(spend.total)} in all.`;
    if (!spend.rows.length) { host.innerHTML = `<p class="empty">No hub requests yet this week.</p>`; return; }
    const list = spend.rows.slice().sort((a, b) => (SPECIAL[a.project] ? 1 : 0) - (SPECIAL[b.project] ? 1 : 0) || b.tokens - a.tokens);
    const max = Math.max(...list.map((r) => r.tokens), 1);
    host.innerHTML = `<div class="spend-legend"><span><i class="lg-other"></i>Other models</span><span><i class="lg-fable"></i>Fable</span></div>` +
      `<div class="spend-head"><span>Project</span><span></span><span>Tokens</span><span>Requests</span></div>` +
      list.map((r) => `<div class="row" title="${esc(r.project)}: ${esc(tokens(r.tokens))} tokens, ${esc(tokens(r.fable_tokens))} on Fable, ${r.requests} requests">
        <span class="p${SPECIAL[r.project] ? " other" : ""}">${esc(SPECIAL[r.project] || r.project)}</span>
        <span class="track"><i class="other"></i><i class="fable"></i></span>
        <span class="v">${esc(tokens(r.tokens))}</span><span class="q">${r.requests.toLocaleString("en")}</span></div>`).join("");
    [...host.querySelectorAll(".row")].forEach((row, i) => {
      const r = list[i], whole = (r.tokens / max) * 100, fable = r.tokens ? (r.fable_tokens / r.tokens) * whole : 0;
      const [o, f] = row.querySelectorAll(".track i");
      o.style.width = Math.max(0, whole - fable) + "%";
      f.style.width = fable + "%";
      if (whole - fable < 0.2) o.hidden = true;
      if (fable < 0.2) f.hidden = true;
    });
  }

  // ---------- load and render ----------
  async function getJSON(path) {
    const r = await fetch(path, { headers: { Accept: "application/json" } });
    return { status: r.status, ok: r.ok, body: await r.json().catch(() => ({})) };
  }
  async function loadVendors() {
    try {
      const v = await getJSON("/api/vendors");
      if (v.ok) return v.body;
      if (v.status !== 404) return { error: "Vendor snapshot unavailable" };
      // /api/vendors is not deployed yet: the same numbers from /api/tools (the M4's usage.json over ssh).
      const t = await getJSON("/api/tools");
      return t.ok ? vendorsFromTools(t.body, Date.now()) : { error: "Vendor readings unavailable" };
    } catch { return { error: "Vendor readings unavailable" }; }
  }
  function renderAll() {
    const data = ui.data, now = data ? ms(data.as_of) : Date.now();
    const rng = range(now);
    ui.charts = [];
    const labs = [data ? claudeLab(data, rng) : { id: "claude", name: "Claude", count: 0, error: "Reading the hub…" },
      ...LABS.slice(1).map(([id, name]) => vendorLab(id, name, ui.vendors, rng))];
    const loaded = (data && Array.isArray(data.accounts) ? data.accounts.filter((a) => a.weekly.pct !== null).length : 0) +
      LABS.slice(1).filter(([id]) => ui.vendors && !ui.vendors.error && ui.vendors.vendors[id] && ui.vendors.vendors[id].pct !== null).length;
    $("top-meta").textContent = `${plural(labs.reduce((n, l) => n + l.count, 0), "account")} · ${loaded} loaded`;
    $("range").textContent = `${dayDate(rng.T0).slice(4)} to ${dayDate(rng.T1 - H).slice(4)}`;
    renderTabs(labs);
    $("limits").replaceChildren(...labs.map((l) => labCard(l, rng)));
    renderAccountList(labs, data || {}, ui.vendors, now);
    if (data) { renderAgents(data.agents); renderSpend(data.spend, now); }
    applyFilter();
  }
  async function load() {
    if (ui.loading) return;
    ui.loading = true;
    $("refresh-now").setAttribute("aria-busy", "true");
    try {
      const [o, v] = await Promise.all([getJSON("/api/overview?window=" + ui.window).catch(() => null), loadVendors()]);
      if (o && o.ok) ui.data = o.body;
      ui.vendors = v;
      renderAll();
      if (!ui.data) $("top-meta").textContent = "The dashboard's data did not load. Refresh to try again.";
    } finally {
      ui.loading = false;
      $("refresh-now").removeAttribute("aria-busy");
    }
  }

  // ---------- controls ----------
  $("refresh-now").addEventListener("click", load);
  const pressOnly = (group, b) => { for (const x of document.querySelectorAll(group + " button")) x.setAttribute("aria-pressed", String(x === b)); };
  for (const b of document.querySelectorAll("#show-mode button")) b.addEventListener("click", () => { ui.mode = b.dataset.mode; pressOnly("#show-mode", b); redraw(); });
  for (const b of document.querySelectorAll("#burn-window button")) b.addEventListener("click", () => {
    if (ui.window === b.dataset.window) return;
    ui.window = b.dataset.window; pressOnly("#burn-window", b); load();
  });
  $("range-prev").addEventListener("click", () => { ui.offset -= 7; renderAll(); });
  $("range-next").addEventListener("click", () => { ui.offset += 7; renderAll(); });
  $("range-today").addEventListener("click", () => { if (ui.offset) { ui.offset = 0; renderAll(); } });
  $("jump-accounts").addEventListener("click", () => $("accounts-list").scrollIntoView({ block: "start" }));
  $("acct-search").addEventListener("input", (e) => { ui.search = e.target.value; if (ui.data) renderAccountList(currentLabs(), ui.data, ui.vendors, ms(ui.data.as_of)); applyFilter(); });
  $("acct-sort").addEventListener("change", (e) => { ui.sort = e.target.value; renderAll(); });
  function currentLabs() {
    const rng = range(ms(ui.data.as_of));
    return [claudeLab(ui.data, rng), ...LABS.slice(1).map(([id, name]) => vendorLab(id, name, ui.vendors, rng))];
  }
  // The sidebar collapses to an icon rail, as the reference's handle does; remembered per browser.
  const app = $("app"), rail = $("rail-toggle");
  const setRail = (on) => {
    app.classList.toggle("rail", on);
    rail.setAttribute("aria-expanded", String(!on));
    rail.setAttribute("aria-label", on ? "Expand the sidebar" : "Collapse the sidebar");
    try { localStorage.setItem("tokenlayer.rail", on ? "1" : "0"); } catch {}
  };
  try { if (localStorage.getItem("tokenlayer.rail") === "1") setRail(true); } catch {}
  rail.addEventListener("click", () => setRail(!app.classList.contains("rail")));

  function route() {
    const controls = location.hash === "#controls";
    $("usage-view").hidden = controls;
    $("controls").hidden = !controls;
    for (const a of document.querySelectorAll(".nav a")) {
      const on = controls ? a.dataset.view === "controls" : a.getAttribute("href") === (location.hash || "#limits");
      if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
    }
    if (!controls) redraw();
  }
  window.addEventListener("hashchange", route);
  route();
  let resizeTimer;
  new ResizeObserver(() => { clearTimeout(resizeTimer); resizeTimer = setTimeout(redraw, 60); }).observe($("usage-view"));
  load();
  setInterval(() => { if (!document.hidden) load(); }, 60000);
})(globalThis);
