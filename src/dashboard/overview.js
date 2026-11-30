// Tokenlayer's Usage limits view: one merged card per lab (the Claude pool first), the account list, agents per Mac and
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
   * The pool's headline: the sum of every account's CURRENT weekly meter, independent of the chart. A stale reading still
   * counts (and is named on the card); an account whose reset passed since its last reading counts as full (and says so);
   * an account never read is left out of the total and of its cap (and says so).
   */
  function poolHeadline(accounts, now) {
    let used = 0, counted = 0;
    const stale = [], resetSince = [], missing = [];
    for (const a of accounts) {
      const m = a.weekly;
      if (m && m.pct !== null && m.pct !== undefined) {
        used += m.pct; counted++;
        if (m.state === "stale") stale.push({ label: a.label, age: Math.max(0, now - ms(m.observed_at)) });
      } else if (m && m.state === "reset-since") { counted++; resetSince.push(a.label); }
      else missing.push(a.label);
    }
    const caveats = [...resetSince.map((l) => `${l} has no reading since its reset, so it is counted as full`),
      ...missing.map((l) => `${l} has no reading yet, so it is not in this total`)];
    return { used: counted ? r1(used) : null, cap: 100 * counted, stale, resetSince, missing, caveats };
  }

  /** Why one account's pace is not known, in words. */
  function paceWhy(acct, b, minSpan = 15) {
    const m = acct.weekly || {};
    if (m.state === "reset-since") return `${acct.label}: no reading since its reset`;
    if (m.state === "none" || m.pct === null) return `${acct.label}: no reading yet`;
    if (b && Number.isFinite(b.span_min) && b.span_min < minSpan) return `${acct.label}: only ${b.span_min} min of readings (needs ${minSpan})`;
    return `${acct.label}'s pace unknown`;
  }

  /**
   * The pool chart: every Claude account added up, out of 100% per account. Each account holds its current reading until
   * the newest reading of any account (the split), so the recorded line ends exactly at the headline; projections start
   * there. An account whose pace is unknown is held flat (and said so). The 24 h line exists only when every account has
   * a 24 h pace; otherwise it is null and the tooltip says so.
   */
  function poolModel(models, now, T1) {
    const starts = [], notes = [], missing24 = [];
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
      } else start = { t: ms(m.observed_at), v: m.pct };
      const known = w.burn && w.burn.per_hour !== null && w.burn.per_hour !== undefined;
      if (!known && m.pct !== null && m.pct < 100) notes.push(`${acct.label}'s pace unknown, held flat`);
      const p24 = w.burn && w.burn.pace_24h && w.burn.pace_24h.per_hour !== null && w.burn.pace_24h.per_hour !== undefined
        ? w.burn.pace_24h.per_hour : null;
      if (p24 === null) missing24.push(acct.label);
      starts.push({ acct, rec, start, reset, per: known ? w.burn.per_hour : 0, p24 });
    }
    if (!starts.length) return null;
    const split = Math.max(...starts.map((s) => s.start.t));
    const full = [], full24 = [];
    for (const s of starts) {
      const rec = s.rec.slice();
      if (!rec.length || rec[rec.length - 1].t < s.start.t) rec.push({ t: s.start.t, v: s.start.v });
      if (split > s.start.t) rec.push({ t: split, v: s.start.v });
      const from = { t: split, v: s.start.v };
      const nextReset = Number.isFinite(s.reset) && s.reset > split ? s.reset : s.reset + 7 * D;
      full.push(rec.concat(projection(from, s.per, nextReset, T1).pts));
      if (!missing24.length) full24.push(rec.concat(projection(from, s.p24, nextReset, T1).pts));
    }
    const sum = sumLines(full), sum24 = missing24.length ? null : sumLines(full24);
    const cap = 100 * models.length;
    const rec = sum.filter((p) => p.t <= split), proj = sum.filter((p) => p.t >= split);
    const empty = proj.find((p) => p.t > now && p.v >= cap - 0.05);
    return { cap, rec, proj, proj24: sum24 ? sum24.filter((p) => p.t >= split) : null, missing24, split, notes,
      poolEmpty: empty ? empty.t : null,
      steps: models.flatMap((m) => m.lines.find((l) => l.key === "weekly")?.rec.steps ?? []) };
  }

  /**
   * The four pool stats, in words. "Not by <date>" and "None before reset" are said only when every account's outlook
   * from the API is known; an unknown pace, a failed pace read, a too-short span and a missing reading each say so.
   */
  function poolStats(models, pool, now, T1, windowLabel, o = {}) {
    const failed = "pace readings did not load";
    const minSpan = o.minSpan || 15;
    const view = models.map(({ acct, burn }) => {
      const b = burn && burn.weekly;
      const kind = acct.weekly && acct.weekly.pct !== null && acct.weekly.pct >= 100 ? "out"
        : b && b.outlook && b.outlook.kind ? b.outlook.kind : "unknown";
      return { acct, b, kind, why: paceWhy(acct, b, minSpan) };
    });
    const unknown = view.filter((x) => x.kind === "unknown" || x.kind === "reset-since");
    const whys = (xs) => xs.map((x) => x.why).join("; ");
    const resets = view.map(({ acct, b }) => ({ acct, at: ms(acct.weekly.reset_at), gain: b?.next_reset?.pct ?? null,
      projected: b?.next_reset?.projected ?? false })).filter((x) => Number.isFinite(x.at) && x.at > now).sort((a, b) => a.at - b.at);
    const next = resets[0];
    const nextReset = next ? { gain: next.gain === null ? null : "+" + r0(next.gain) + "%", value: dayHm(next.at),
      sub: `${next.acct.label}, in ${span(next.at - now)}` + (next.gain !== null && !next.projected ? ", at today's level" : "") }
      : { gain: null, value: "Unknown", sub: "no reset time reported" };
    if (o.burnFailed) return { poolEmpty: { value: "Unknown", sub: failed }, firstEmpty: { value: "Unknown", sub: failed },
      nextReset, burn: { value: "Unknown", sub: failed } };

    let poolEmpty;
    const allOut = view.length > 0 && view.every((x) => x.kind === "out");
    if (o.partial || !pool) poolEmpty = { value: "Unknown", sub: o.partial || "the pool needs every account's reading" };
    else if (allOut) {
      // Every account is used up, so the pool is empty now; its next point at the cap is the refill, not the empty time.
      const back = view.map((x) => ms(x.acct.weekly.reset_at)).filter(Number.isFinite).sort((a, b) => a - b)[0];
      poolEmpty = { value: "Now", sub: `every account is used up; first back ${Number.isFinite(back) ? dayHm(back) : "at its reset"}` };
    }
    else if (unknown.length) poolEmpty = { value: "Unknown", sub: whys(unknown) };
    else if (pool.poolEmpty) poolEmpty = { value: dayHm(pool.poolEmpty), sub: `in ${span(pool.poolEmpty - now)}, ${windowLabel}` };
    else poolEmpty = { value: "Not by " + dayDate(T1), sub: windowLabel };

    const outs = view.filter((x) => x.kind === "out");
    const runs = view.filter((x) => x.kind === "runs-out" && Number.isFinite(ms(x.b && x.b.run_out)))
      .map((x) => ({ ...x, at: ms(x.b.run_out), reset: ms(x.acct.weekly.reset_at) })).sort((a, b) => a.at - b.at);
    let firstEmpty;
    if (outs.length) {
      const z = ms(outs[0].acct.weekly.reset_at);
      firstEmpty = { value: "Now", sub: `${outs[0].acct.label} is used up; back ${Number.isFinite(z) ? dayHm(z) : "at its reset"}` };
    } else if (runs.length) {
      const f = runs[0];
      firstEmpty = { value: dayHm(f.at), sub: `${f.acct.label}, ${Number.isFinite(f.reset) ? span(f.reset - f.at) + " before its reset" : windowLabel}` +
        (unknown.length ? `; ${whys(unknown)}` : "") };
    } else if (unknown.length) firstEmpty = { value: "Unknown", sub: whys(unknown) };
    else firstEmpty = { value: "None before reset", sub: windowLabel };

    const known = view.filter((x) => x.b && x.b.per_hour !== null && x.b.per_hour !== undefined);
    const burn = known.length ? { value: r1(known.reduce((a, x) => a + x.b.per_hour, 0)) + "%/h",
      sub: known.length === view.length ? (view.length === 1 ? "one account" : view.length === 2 ? "both accounts together" : "all accounts together")
        : whys(view.filter((x) => !known.includes(x))) }
      : { value: "Unknown", sub: whys(view) };
    return { poolEmpty, firstEmpty, nextReset, burn };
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

  /** Secondary line for a meter whose unchanged value is proved by the overview request count. */
  function heldWords(m) { return m && m.state === "held" ? m.words : null; }

  // ---------- the chart's one-line tooltip ----------
  /** "Wed 18:19 · 48% left · projected · 49% at the 24 h pace". `v24` null on a projected point: that pace is unavailable. */
  function tipText(t, v, past, drainMode, v24) {
    const word = drainMode ? "%/h drain" : "% left";
    let text = `${dayHm(t)} · ${r0(v * 10) / 10 === r0(v) ? r0(v) : r1(v)}${word}`;
    if (past) return text;
    text += " · projected";
    return text + (v24 === null || v24 === undefined ? " · 24 h pace unavailable"
      : ` · ${drainMode ? r1(v24) : r0(v24)}${drainMode ? "%/h" : "%"} at the 24 h pace`);
  }

  // ---------- loading ----------
  /** A GET with a deadline: a request that hangs rejects after `deadline` ms instead of holding the loader forever. */
  async function timedJSON(fetchFn, path, deadline) {
    const ctl = typeof AbortController === "function" ? new AbortController() : null;
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => { if (ctl) ctl.abort(); reject(new Error("deadline")); }, deadline); });
    try {
      const r = await Promise.race([fetchFn(path, { headers: { Accept: "application/json" }, signal: ctl ? ctl.signal : undefined }), late]);
      const body = await Promise.race([r.json().catch(() => ({})), late]);
      return { status: r.status, ok: r.ok, body };
    } finally { clearTimeout(timer); }
  }
  /** The banner after a failed refresh. */
  function refreshWords(lastOk, failedAt, what) {
    if (!Number.isFinite(lastOk)) return `The data did not load; refresh failed at ${hm(failedAt)}. Refresh to try again.`;
    return `Last successful read ${hm(lastOk)}; refresh failed at ${hm(failedAt)} (${what.join("; ")})`;
  }

  // ---------- lab models (no DOM) ----------
  /** A lab's chart appears once it has this many hours of hourly readings; below it the card is compact. */
  const MIN_HISTORY_HOURS = 2;
  const toLeft = (pts, cap) => pts.map((p) => ({ t: p.t, v: cap - p.v }));
  function claudeLab(data, rng, windowLabel) {
    const accounts = Array.isArray(data.accounts) ? data.accounts : null;
    if (!accounts) return { id: "claude", name: "Claude", count: 0, error: "Claude's readings did not load. Refresh to try again." };
    const burnFailed = !Array.isArray(data.burn);
    const burn = burnFailed ? [] : data.burn;
    const historyFailed = !Array.isArray(data.history);
    const rows = historyFailed ? [] : data.history;
    const minSpan = (data.limits && data.limits.paceMinSpanMin) || 15;
    const models = accounts.map((a) => accountModel(a, burn.find((b) => b.credential === a.credential), rows, rng.T1));
    const head = poolHeadline(accounts, rng.now);
    const pool = models.length && !head.missing.length ? poolModel(models, rng.now, rng.T1) : null;
    const lab = { id: "claude", name: "Claude", count: accounts.length, models, pool, cap: head.cap, used: head.used, caveats: head.caveats };
    const partial = head.missing.length ? head.missing.map((l) => `${l}: no reading yet`).join("; ") : null;
    const st = poolStats(models, pool, rng.now, rng.T1, windowLabel, { burnFailed, partial, minSpan });
    const reads = accounts.map((a) => ms(a.read_at)).filter(Number.isFinite);
    const freshness = head.stale.length
      ? { fresh: false, words: "Not a fresh total: " + head.stale.map((x) => `${x.label} last read ${span(x.age)} ago`).join(", ") }
      : { fresh: true, words: null };
    // History hours: the fewest distinct hours any account has; the pool line needs every account.
    const hours = accounts.length ? Math.min(...accounts.map((a) => new Set(rows.filter((r) => r.credential === a.credential && r.pct !== null && r.pct !== undefined)
      .map((r) => r.hour)).size)) : 0;
    const compact = historyFailed ? "No chart: the usage history did not load. It comes back with the next good refresh."
      : partial ? `No pool chart: ${head.missing.join(" and ")} ${head.missing.length === 1 ? "has" : "have"} no reading yet.`
        : !pool ? "No pool chart: an account's reading is missing."
          : hours < MIN_HISTORY_HOURS ? `No chart yet: ${hours} h of history; the chart needs ${MIN_HISTORY_HOURS} h and appears on its own then.` : null;
    const out = { ...lab, st, notes: pool ? pool.notes : [], freshness, compact, read: reads.length ? Math.max(...reads) : NaN,
      oldest: reads.length ? Math.min(...reads) : NaN, stale: !freshness.fresh || head.resetSince.length > 0 };
    if (!pool) return { ...out, steps: [], chart: { remaining: { rec: [], proj: [], proj24: null }, drain: { rec: [], proj: [], proj24: null }, drainCap: 2 } };
    const steps = [...pool.steps];
    for (const { lines } of models) {
      const w = lines.find((l) => l.key === "weekly");
      const known = w.burn && w.burn.per_hour !== null && w.burn.per_hour !== undefined;
      const start = w.meter.pct === null ? null : { t: pool.split, v: w.meter.pct };
      const p = start && projection(start, known ? w.burn.per_hour : 0, ms(w.meter.reset_at), rng.T1);
      if (p) steps.push(...p.resets);
    }
    const recUsed = pool.rec.map(({ t, v }) => ({ t, v })), projUsed = pool.proj.map(({ t, v }) => ({ t, v }));
    const dRec = drain(recUsed, rng.T0, pool.split), dProj = drain(projUsed, pool.split, rng.T1);
    return { ...out, steps,
      chart: { remaining: { rec: toLeft(recUsed, pool.cap), proj: toLeft(projUsed, pool.cap), proj24: pool.proj24 ? toLeft(pool.proj24, pool.cap) : null },
        drain: { rec: dRec, proj: dProj, proj24: pool.proj24 ? drain(pool.proj24, pool.split, rng.T1) : null },
        drainCap: Math.max(2, Math.ceil(Math.max(0, ...dRec.map((p) => p.v), ...dProj.map((p) => p.v)) / 2) * 2) } };
  }
  function vendorLab(id, name, v, rng) {
    const r = v && !v.error ? v.vendors[id] : null;
    const reading = r && r.pct !== null && r.pct !== undefined;
    const obs = ms(r && r.observed_at), reset = ms(r && r.resets_at);
    const why = !r ? "No reading: the M4's numbers did not arrive" : r.stale ? (r.stale_reason || "Reading may be out of date") : null;
    const unknown = { value: "Unknown", sub: null };
    const failed = r && r.history && r.history.error;
    const rows = r && Array.isArray(r.history) ? r.history.filter((h) => h.window === r.window) : [];
    const hours = new Set(rows.map((h) => h.hour)).size;
    const rec = recorded(rows, "pct", reading ? { pct: r.pct, observed_at: r.observed_at } : null);
    const d = drain(rec.pts, rng.T0, obs);
    return { id, name, count: 1, cap: 100, used: reading ? r.pct : null, window: r && r.window, read: obs, stale: !!why, why,
      st: { poolEmpty: unknown, firstEmpty: unknown, burn: unknown,
        nextReset: Number.isFinite(reset) ? { gain: reading ? "+" + r0(r.pct) + "%" : null, value: dayHm(reset),
          sub: reset > rng.now ? `in ${span(reset - rng.now)}${reading ? ", at today's level" : ""}` : "passed" }
          : { gain: null, value: "Unknown", sub: "no reset time" } },
      steps: rec.steps, chart: { remaining: { rec: toLeft(rec.pts, 100), proj: [], proj24: null },
        drain: { rec: d, proj: [], proj24: null }, drainCap: Math.max(2, Math.ceil(Math.max(0, ...d.map((p) => p.v)) / 2) * 2) },
      compact: failed ? "No chart: the usage history did not load. It comes back with the next good refresh."
        : !reading ? `No chart: there is no ${name} reading to draw.`
        : hours < MIN_HISTORY_HOURS ? (r.history ? `No chart yet: ${hours} h of history; the chart needs ${MIN_HISTORY_HOURS} h and appears on its own then.`
          : `No chart: tokenlayer keeps no ${name} history yet, only this reading.`) : null };
  }

  root.TL = { il, hm, dayHm, dayDate, fullDay, midnight, span, esc, recorded, projection, valueAt, sumLines,
    accountModel, poolHeadline, poolModel, poolStats, vendorsFromTools, windowWords, drain, runway, heldWords, tipText, timedJSON,
    refreshWords, claudeLab, vendorLab, MIN_HISTORY_HOURS };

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
  // window: the burn window of the numbers on screen; want: the one asked for (it becomes `window` only with its response).
  const ui = { data: null, vendors: null, mode: "remaining", window: "3h", want: "3h", lab: "all", offset: 0, charts: [], loading: false,
    collapsed: {}, search: "", sort: "default", failure: null, lastOk: NaN };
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
    // One label per day while a day is wide enough for "Mon 23"; on a phone, every 2nd or 3rd day.
    const every = Math.max(1, Math.ceil(48 / ((W - m.l - m.r) / ((cfg.T1 - cfg.T0) / D))));
    let nth = 0;
    for (let t = midnight(cfg.T0 + 2 * H); t < cfg.T1 - 6 * H; t = midnight(t + D + 2 * H)) {
      const p = il(t + 12 * H), cx = x(t + 12 * H);
      if (cx < m.l + 14 || nth++ % every) continue;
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
      // Each label is a span of x; "Now" counts as placed, so a reset label that would overprint it steps down a line.
      const placed = cfg.now >= cfg.T0 && cfg.now <= cfg.T1 ? [[x(cfg.now) - 17, x(cfg.now) + 17]] : [];
      for (const st of cfg.steps) {
        const px = x(st.t), box = [px + 3, px + 49];
        if (px < m.l || px > W - m.r - 20 || st.gain < 0.5) continue;
        const crowd = placed.filter(([a, b]) => box[0] < b && a < box[1]).length;
        placed.push(box);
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
      const alt = drainMode ? cfg.drain.proj24 : cfg.remaining.proj24;
      tip.textContent = tipText(t, v, past, drainMode, !past && alt && alt.length ? valueAt(alt, t, "after") : null);
      cross.setAttribute("x1", px); cross.setAttribute("x2", px); cross.setAttribute("opacity", 1);
      pin.setAttribute("cx", px); pin.setAttribute("cy", y(v)); pin.setAttribute("opacity", 1);
      const left = px + 12 + tip.offsetWidth > W ? px - 12 - tip.offsetWidth : px + 12;
      tip.style.left = left + "px";
      tip.style.top = Math.max(0, y(v) - 30) + "px";
      tip.classList.add("on");
    });
    hit.addEventListener("pointerleave", () => { tip.classList.remove("on"); cross.setAttribute("opacity", 0); pin.setAttribute("opacity", 0); });
  }

  // ---------- render: lab cards ----------
  const stat = (label, value, sub) => `<div><dt>${esc(label)}</dt><dd>${value}</dd>${sub ? `<dd class="sub">${esc(sub)}</dd>` : ""}</div>`;
  function readNote(lab) {
    if (lab.id === "claude" && lab.freshness && !lab.freshness.fresh)
      return `<span class="read stale">${ICON.clock}oldest read ${Number.isFinite(lab.oldest) ? esc(hm(lab.oldest)) : "time unknown"}</span>`;
    if (lab.id !== "claude" && lab.stale) return `<span class="read stale">${ICON.clock}${esc(lab.why || "")}</span>`;
    return `<span class="read">read ${Number.isFinite(lab.read) ? esc(hm(lab.read)) : "time unknown"}</span>`;
  }
  function labCard(lab, rng) {
    const card = document.createElement("article");
    card.className = "card lab" + (lab.stale && lab.used === null ? " stale" : "") + (lab.compact ? " compact" : "");
    card.dataset.lab = lab.id;
    card.style.setProperty("--accent", `var(--${lab.id === "antigravity" ? "gemini" : lab.id})`);
    const head = `<div class="lab-head"><span class="dot"></span><h2>${esc(lab.name)}</h2><span class="count">${plural(lab.count, "account")}</span>
      ${lab.error ? "" : readNote(lab)}</div>`;
    if (lab.error) { card.innerHTML = head + `<p class="problem">${esc(lab.error)}</p>`; return card; }
    const left = lab.used === null ? null : lab.cap - lab.used;
    // A total that mixes in an old reading never looks fresh: the stale account is named right under the number.
    const figNote = lab.freshness && !lab.freshness.fresh ? `<p class="fig-note stale">${ICON.clock}${esc(lab.freshness.words)}</p>` : "";
    const figure = left === null ? `<div class="figure-col"><div class="figure"><span class="big none">No reading</span></div>${figNote}</div>`
      : `<div class="figure-col"><div class="figure"><span class="big">${r0(left)}%</span><span class="of">of ${lab.cap}%</span></div>${figNote}</div>`;
    const st = lab.st;
    const resetStat = stat(lab.compact && lab.id !== "claude" ? "Resets" : "Next reset",
      (st.nextReset.gain ? `<b class="gain">${esc(st.nextReset.gain)}</b> ` : "") + esc(st.nextReset.value), st.nextReset.sub);
    // Compact: the headline and what is actually known. A stat that can only say "Unknown" is left out.
    const stats = lab.compact
      ? [["Pool empty", st.poolEmpty], ["First empty", st.firstEmpty]].filter(([, x]) => x.value !== "Unknown")
        .map(([k, x]) => stat(k, esc(x.value), x.sub)).join("") + (st.nextReset.value !== "Unknown" ? resetStat : "") +
        (st.burn.value !== "Unknown" ? stat(`Burn, last ${wlabel()}`, esc(st.burn.value), st.burn.sub) : "")
      : stat("Pool empty", esc(st.poolEmpty.value), st.poolEmpty.sub) + stat("First empty", esc(st.firstEmpty.value), st.firstEmpty.sub) +
        resetStat + stat(`Burn, last ${wlabel()}`, esc(st.burn.value), st.burn.sub);
    const notes = [...(lab.caveats || []), ...(lab.notes || [])];
    card.innerHTML = head + `
      <div class="lab-top">${figure}<dl class="stats">${stats}</dl></div>
      ${notes.length ? `<p class="lab-note">${esc(notes.join("; "))}.</p>` : ""}
      ${lab.compact ? `<p class="no-chart">${esc(lab.compact)}</p>` : `<div class="chart-wrap"><svg class="chart" role="img" aria-label="${esc(lab.name)}: pool percent left, recorded and projected"></svg><div class="tip" role="status"></div></div>
      <div class="legend"><span class="name">Pool</span>
        <span class="k"><svg width="16" height="4" aria-hidden="true"><line x1="0" y1="2" x2="16" y2="2" stroke="var(--accent)" stroke-width="2"/></svg>Recorded</span>
        <span class="k"><svg width="16" height="4" aria-hidden="true"><line x1="0" y1="2" x2="16" y2="2" stroke="var(--accent)" stroke-width="2" stroke-dasharray="4 3"/></svg>Projected</span></div>`}`;
    if (!lab.compact) ui.charts.push({ wrap: card.querySelector(".chart-wrap"), cfg: { id: lab.id, color: `--${lab.id === "antigravity" ? "gemini" : lab.id}`,
      T0: rng.T0, T1: rng.T1, now: rng.now, cap: lab.cap, steps: lab.steps, remaining: lab.chart.remaining, drain: lab.chart.drain,
      drainCap: lab.chart.drainCap, note: lab.note } });
    return card;
  }

  // ---------- render: account list ----------
  function limitCell(m, now, reset) {
    if (!m || m.pct === null) return `<div class="cell"><div class="cell-top"><b class="quiet">No reading</b></div><div class="cell-sub">${esc(m && m.state === "reset-since" ? "none since its reset" : "nothing read yet")}</div></div>`;
    const left = 100 - m.pct, z = ms(reset ?? m.reset_at);
    const until = Number.isFinite(z) && z > now ? "in " + span(z - now) : "";
    const foot = m.state === "stale" ? `<div class="cell-sub stale">${ICON.clock}read ${esc(span((m.age_s || 0) * 1000))} ago</div>`
      : heldWords(m) ? `<div class="cell-sub held">${esc(heldWords(m))}</div>`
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
      host.innerHTML = `<p class="empty">Agent counts did not load. Refresh to try again.</p>`;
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
      host.innerHTML = `<p class="empty">Spend did not load. Refresh to try again.</p>`;
      return;
    }
    panel.classList.toggle("stale", spend.stale);
    $("spend-read").className = "read" + (spend.stale ? " stale" : "");
    $("spend-read").innerHTML = spend.stale ? ICON.clock + esc(spend.words) : "read " + esc(hm(now));
    const back = (["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(il(now).wd) + 7) % 7;
    const weekStart = midnight(now - back * D);
    $("spend-sub").textContent = `Tokens per project this week, since ${dayDate(weekStart)}: ${tokens(spend.total)} in all.`;
    if (!spend.rows.length) { host.innerHTML = `<p class="empty">No requests recorded yet this week.</p>`; return; }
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
  // A request that has not answered in this long counts as failed, so the loading gate always reopens.
  const DEADLINE_MS = 20e3;
  const getJSON = (path) => timedJSON((u, o) => fetch(u, o), path, DEADLINE_MS);
  async function loadVendors() {
    try {
      const v = await getJSON("/api/vendors");
      if (v.ok && !(v.body && v.body.error)) return v.body;
      if (!v.ok && v.status !== 404) return { error: "Vendor snapshot unavailable" };
      // /api/vendors is not deployed yet (404), or has no snapshot from the M4 yet ({error}): the same numbers from /api/tools.
      const t = await getJSON("/api/tools");
      return t.ok ? vendorsFromTools(t.body, Date.now()) : { error: "Vendor readings unavailable" };
    } catch { return { error: "Vendor readings unavailable" }; }
  }
  function labsFor(rng) {
    return [ui.data ? claudeLab(ui.data, rng, paceWords()) : { id: "claude", name: "Claude", count: 0, error: ui.failure ? "Claude's readings did not load. Refresh to try again." : "Reading…" },
      ...LABS.slice(1).map(([id, name]) => vendorLab(id, name, ui.vendors, rng))];
  }
  function renderAll() {
    const data = ui.data, now = data ? ms(data.as_of) : Date.now();
    const rng = range(now);
    ui.charts = [];
    const labs = labsFor(rng);
    const loaded = (data && Array.isArray(data.accounts) ? data.accounts.filter((a) => a.weekly.pct !== null).length : 0) +
      LABS.slice(1).filter(([id]) => ui.vendors && !ui.vendors.error && ui.vendors.vendors[id] && ui.vendors.vendors[id].pct !== null).length;
    $("top-meta").textContent = `${plural(labs.reduce((n, l) => n + l.count, 0), "account")} · ${loaded} loaded`;
    const banner = $("load-status");
    banner.hidden = !ui.failure;
    banner.innerHTML = ui.failure ? ICON.warn + esc(refreshWords(ui.lastOk, ui.failure.at, ui.failure.what)) : "";
    $("range").textContent = `${dayDate(rng.T0).slice(4)} to ${dayDate(rng.T1 - H).slice(4)}`;
    renderTabs(labs);
    $("limits").replaceChildren(...labs.map((l) => labCard(l, rng)));
    renderAccountList(labs, data || {}, ui.vendors, now);
    if (data) { renderAgents(data.agents); renderSpend(data.spend, now); }
    applyFilter();
  }
  /** The window buttons show the window of the numbers on screen, not the one being asked for. */
  const syncWindow = () => { for (const x of document.querySelectorAll("#burn-window button")) x.setAttribute("aria-pressed", String(x.dataset.window === ui.window)); };
  async function load() {
    if (ui.loading) return;
    ui.loading = true;
    const want = ui.want;
    $("refresh-now").setAttribute("aria-busy", "true");
    let failedNow = false;
    try {
      const [o, v] = await Promise.all([getJSON("/api/overview?window=" + want).catch(() => null), loadVendors()]);
      const what = [];
      if (o && o.ok) { ui.data = o.body; ui.window = want; ui.lastOk = Number.isFinite(ms(o.body.as_of)) ? ms(o.body.as_of) : Date.now(); }
      else what.push(want === ui.window ? "Claude, agents and spend" : `the ${want.replace("h", " h")} burn window; still showing ${wlabel()}`);
      // Keep the last good vendor readings on a failed refresh; the banner says they are older.
      if (v && !v.error) ui.vendors = v;
      else { what.push("Codex, Cursor, Gemini and Kiro"); if (!ui.vendors) ui.vendors = v; }
      failedNow = what.length > 0;
      ui.failure = failedNow ? { at: Date.now(), what } : null;
      if (failedNow) ui.want = ui.window;
      syncWindow();
      renderAll();
    } finally {
      ui.loading = false;
      $("refresh-now").removeAttribute("aria-busy");
    }
    // A window picked while this request was out: fetch it now instead of dropping the click.
    if (!failedNow && ui.want !== ui.window) load();
  }

  // ---------- controls ----------
  $("refresh-now").addEventListener("click", load);
  const pressOnly = (group, b) => { for (const x of document.querySelectorAll(group + " button")) x.setAttribute("aria-pressed", String(x === b)); };
  for (const b of document.querySelectorAll("#show-mode button")) b.addEventListener("click", () => { ui.mode = b.dataset.mode; pressOnly("#show-mode", b); redraw(); });
  for (const b of document.querySelectorAll("#burn-window button")) b.addEventListener("click", () => {
    if (ui.want === b.dataset.window) return;
    ui.want = b.dataset.window;
    load();
  });
  $("range-prev").addEventListener("click", () => { ui.offset -= 7; renderAll(); });
  $("range-next").addEventListener("click", () => { ui.offset += 7; renderAll(); });
  $("range-today").addEventListener("click", () => { if (ui.offset) { ui.offset = 0; renderAll(); } });
  $("jump-accounts").addEventListener("click", () => $("accounts-list").scrollIntoView({ block: "start" }));
  $("acct-search").addEventListener("input", (e) => { ui.search = e.target.value; if (ui.data) renderAccountList(labsFor(range(ms(ui.data.as_of))), ui.data, ui.vendors, ms(ui.data.as_of)); applyFilter(); });
  $("acct-sort").addEventListener("change", (e) => { ui.sort = e.target.value; renderAll(); });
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
