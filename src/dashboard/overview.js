// Tokenlayer's read-only pages. Usage limits (/): one merged card per lab (the Claude pool first) and the account list.
// Agents per Mac (/agents) and Spend by project (/spend) each have their own page. Reads GET /api/overview and
// GET /api/vendors. The identity endpoint is read-only but requires an explicit CSRF-protected POST reveal.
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
  const cap1 = (w) => w.charAt(0).toUpperCase() + w.slice(1);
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
        // Hold to the next read hour. The account chart breaks this line at gaps in the hourly history.
        if (Number.isFinite(hour) && hour > prev.t) pts.push({ t: hour, v: prev.v });
      }
      pts.push({ t, v });
      if (v >= 100 && (!prev || prev.v < 100)) outs.push({ t });
      prev = { t, v, reset_at: r.reset_at };
    }
    const obs = ms(m && m.observed_at);
    if (m && m.state !== "inferred-full" && m.pct !== null && Number.isFinite(obs) && (!prev || obs > prev.t)) {
      if (prev && m.pct < prev.v && Number.isFinite(ms(prev.reset_at)) && ms(prev.reset_at) <= obs) {
        const z = ms(prev.reset_at);
        pts.push({ t: z, v: prev.v }, { t: z, v: 0 });
        steps.push({ t: z, gain: prev.v });
      }
      pts.push({ t: obs, v: m.pct });
      if (m.pct >= 100 && (!prev || prev.v < 100)) outs.push({ t: obs });
    }
    if (m && m.state === "inferred-full" && Number.isFinite(ms(m.inferred_from))) {
      const at = ms(m.inferred_from), until = ms(m.inferred_at);
      const before = pts.filter(p => p.t < at), last = before.at(-1);
      pts.length = 0; pts.push(...before);
      if (last) { pts.push({t:at,v:last.v}); steps.push({t:at,gain:last.v,inferred:true}); }
      pts.push({t:at,v:0});
      return {pts,steps,outs,inferred:[{t:at,v:0},{t:Number.isFinite(until)?until:at,v:0}]};
    }
    return { pts, steps, outs };
  }

  /** The dashed line: a straight line at `perHour` from `start`, full at 100% used, back to 0 at each reset. It goes on past
   * a reset only when `resetPeriod` says when the next one comes; a window that starts at its first use has none (NaN). */
  function projection(start, perHour, resetAt, T1, resetPeriod = 7 * D) {
    if (!start || perHour === null || perHour === undefined || !Number.isFinite(perHour)) return null;
    const pts = [{ t: start.t, v: start.v }], resets = [];
    let t = start.t, v = start.v, z = resetAt, empty = null;
    while (t < T1) { // each round moves t to a later reset or ends the line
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
        if (!(resetPeriod > 0)) break;
        t = z; v = 0; z = z + resetPeriod;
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
      const start = m.pct === null || m.state === "inferred-full" ? null : { t: ms(m.observed_at), v: m.pct };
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
        if (m.state === "inferred-full") resetSince.push(a.label);
        if (m.state === "stale") stale.push({ label: a.label, age: Math.max(0, now - ms(m.observed_at)) });
      } else missing.push(a.label);
    }
    const caveats = [...resetSince.map((l) => `${l}: 100% left · inferred from its reset`),
      ...missing.map((l) => `${l} has no reading yet, so it is not in this total`)];
    return { used: counted ? r1(used) : null, cap: 100 * counted, stale, resetSince, missing, caveats };
  }

  /**
   * Fable with every account together. Each account has its own Fable allowance, and the hub reports it as that
   * account's 7d_oi utilization, so each account counts as its own "% left of 100%", the same figure as its own tile.
   * The total is in those per-account points: the hub sends no allowance sizes, so it is not a weighted amount.
   * Only current contributions count: a fresh reading, or a held one (proven unchanged: no Fable request since it).
   * kind "dated": a stale reading, kept as last-known usage with its age, out of the total.
   * kind "disabled": the account is disabled, so not available now; its last reading is kept, out of the total.
   * kind "unknown": no Fable reading, or none since its reset. The hub has no entitlement signal, so this is never
   * read as zero, full or "not on this account".
   * firstReset names the earliest known future reset; complete is false when any account's next reset is unknown.
   */
  function fablePool(accounts, now) {
    const parts = accounts.map((a) => {
      const m = a.fable || { state: "none", pct: null };
      const reset = ms(m.reset_at), read = m.pct !== null && m.pct !== undefined;
      const last = read ? r1(Math.max(0, 100 - m.pct)) : null;
      const kind = a.status === "disabled" || a.disabled === true ? "disabled"
        : !read ? "unknown" : m.state === "stale" ? "dated" : "current";
      return { label: a.label, credential: a.credential, kind, left: kind === "current" ? last : null, last, state: m.state, reset,
        age_s: read ? m.age_s : null, held: kind === "current" ? heldWords(m) : null,
        why: read ? null : "No Fable reading yet" };
    });
    const current = parts.filter((p) => p.kind === "current");
    const future = parts.filter((p) => Number.isFinite(p.reset) && p.reset > now).sort((a, b) => a.reset - b.reset);
    return { left: current.length ? r1(current.reduce((s, p) => s + p.left, 0)) : null, cap: 100 * current.length, of: 100 * parts.length,
      current: current.length, total: parts.length, parts, excluded: parts.filter((p) => p.kind !== "current").map((p) => p.label),
      firstReset: future.length ? { label: future[0].label, at: future[0].reset, complete: future.length === parts.length } : null };
  }

  /** Why one account's pace is not known, in words. */
  function paceWhy(acct, b, minSpan = 15) {
    const m = acct.weekly || {};
    if (m.state === "inferred-full") return `${acct.label}: 100% left · inferred; no measured pace yet`;
    if (m.state === "none" || m.pct === null) return `${acct.label}: no reading yet`;
    if (b && Number.isFinite(b.span_min) && b.span_min < minSpan) return `${acct.label}: only ${b.span_min} min of readings (needs ${minSpan})`;
    return `${acct.label}'s pace unknown`;
  }

  const dispatchPool = (...args) => root.TLDispatchPool(...args);

  /**
   * The pool chart: every Claude account added up, out of 100% per account. Each account holds its current reading until
   * the newest reading of any account (the split), so the recorded line ends exactly at the headline; projections start
   * there. Confirmed OFF dispatches combined measured demand in selector rank order; other modes retain
   * independent account paces. Unknown combined demand draws no prediction. Resets and cooling reselect the first route.
   */
  function poolModel(models, now, T1, routing) {
    const fillFirst = !!routing && routing.mode === "off" && routing.applied === "OFF";
    const starts = [], notes = [], missing24 = [];
    for (const { acct, lines } of models) {
      const w = lines.find((l) => l.key === "weekly");
      if (!w) return null;
      const m = w.meter, reset = ms(m.reset_at);
      let rec = w.rec.pts.slice(), start;
      if (m.state === "inferred-full") {
        const at = ms(m.inferred_from);
        if (!rec.some(p=>p.t === at && p.v === 0)) rec.push({t:at,v:0});
        rec.push({t:now,v:0});
        start = {t:now,v:0};
      } else if (m.pct === null) return null;
      else start = { t: ms(m.observed_at), v: m.pct };
      const known = w.burn && w.burn.per_hour !== null && w.burn.per_hour !== undefined;
      if (!fillFirst && !known && m.pct !== null && m.pct < 100) notes.push(`${acct.label}'s pace unknown, held flat`);
      const p24 = w.burn && w.burn.pace_24h && w.burn.pace_24h.per_hour !== null && w.burn.pace_24h.per_hour !== undefined
        ? w.burn.pace_24h.per_hour : null;
      if (p24 === null) missing24.push(acct.label);
      starts.push({ acct, rec, start, reset, per: known ? w.burn.per_hour : null, p24 });
    }
    if (!starts.length) return null;
    if (fillFirst) starts.sort((a,b)=>(a.acct.route_rank ?? Infinity)-(b.acct.route_rank ?? Infinity));
    const enabled = a => a.blocked === null || (a.blocked === undefined && !['disabled','error'].includes(a.status));
    const split = Math.max(...starts.map((s) => s.start.t), fillFirst ? now : -Infinity);
    const full = [], full24 = [];
    for (const s of starts) {
      const rec = s.rec.slice();
      if (!rec.length || rec[rec.length - 1].t < s.start.t) rec.push({ t: s.start.t, v: s.start.v });
      if (split > s.start.t) rec.push({ t: split, v: s.start.v });
      const from = { t: split, v: s.start.v };
      const nextReset = Number.isFinite(s.reset) && s.reset > split ? s.reset : s.reset + 7 * D;
      full.push(rec.concat(projection(from, s.per ?? 0, nextReset, T1).pts));
      if (!missing24.length) full24.push(rec.concat(projection(from, s.p24, nextReset, T1).pts));
    }
    let sum = sumLines(full), sum24 = missing24.length ? null : sumLines(full24);
    let demand = null, routed = null, routed24 = null, resetRoutes = null;
    if (fillFirst) {
      const known = starts.filter(s=>Number.isFinite(s.per) && s.per >= 0);
      const serving = starts.find(s=>enabled(s.acct) && s.start.v < 100 && !(ms(s.acct.cooldown_until)>split))
        || starts.find(s=>enabled(s.acct) && s.start.v < 100);
      demand = known.length && (!serving || Number.isFinite(serving.per)) ? known.reduce((n,s)=>n+s.per,0) : null;
      const state = starts.map(s=>({id:s.acct.credential, used:s.start.v,
        reset:Number.isFinite(s.reset) ? s.reset > split ? s.reset : s.reset+7*D : null,
        enabled:enabled(s.acct), cool:ms(s.acct.cooldown_until)}));
      routed = dispatchPool(state,demand,split,T1);
      // Stats describe the next reset even when the chosen chart ends before it.
      const resetEnd = Math.max(T1, ...state.map(a=>a.reset).filter(Number.isFinite));
      resetRoutes = (resetEnd > T1 ? dispatchPool(state,demand,split,resetEnd) : routed)?.routes ?? null;
      const known24 = starts.filter(s=>Number.isFinite(s.p24) && s.p24 >= 0);
      routed24 = dispatchPool(state,known24.length && (!serving || Number.isFinite(serving.p24)) ? known24.reduce((n,s)=>n+s.p24,0) : null,split,T1);
      sum = [...sum.filter(p=>p.t < split), ...(routed ? routed.points : [{t:split,v:state.reduce((n,a)=>n+a.used,0)}])];
      sum24 = routed24 ? routed24.points : null;
      notes.push('Routing: fill-first, hub order; session affinity and per-model cooling may differ');
      notes.push('Recent pace comparison follows hub routing');
      for (const s of starts) if (enabled(s.acct) && s.start.v < 100 && ms(s.acct.cooldown_until)>split)
        notes.push(`${s.acct.label} cooling until ${dayHm(ms(s.acct.cooldown_until))}`);
      const first = starts.find(s=>s.start.v < 100 && enabled(s.acct) && !(ms(s.acct.cooldown_until)>split));
      for (const a of starts) if (first && enabled(a.acct) && starts.indexOf(a)>starts.indexOf(first)) notes.push(`${a.acct.label} waiting behind ${first.acct.label} (fill-first)`);
      if (demand === null) notes.push('Pool demand unknown; no recent-pace projection');
    } else if (routing) {
      notes.push('Split by model family; each account projected on its own pace');
      if (!['OFF','ON'].includes(routing.applied)) notes.push(`Routing state unconfirmed (${routing.applied ?? 'unknown'})`);
    }
    const cap = 100 * models.length;
    const rec = sum.filter((p) => p.t <= split), proj = fillFirst && !routed ? [] : sum.filter((p) => p.t >= split);
    const empty = proj.find((p) => p.t > now && p.v >= cap - 0.05);
    const inferredFrom = models.map(m=>m.acct.weekly).filter(m=>m.state === "inferred-full").map(m=>ms(m.inferred_from)).filter(Number.isFinite);
    const inferred = inferredFrom.length ? rec.filter(p=>p.t >= Math.min(...inferredFrom)) : null;
    return { cap, rec, inferred, proj, fillFirst, demand, resetRoutes, routes:routed ? routed.routes : null, routes24:routed24 ? routed24.routes : null, proj24: sum24 ? sum24.filter((p) => p.t >= split) : null, missing24, split, notes,
      unavailable: fillFirst && starts.every(s=>!enabled(s.acct) || s.start.v >= 100)
        ? 'no account can serve: '+starts.map(s=>`${s.acct.label} ${!enabled(s.acct) ? s.acct.blocked === 'auth' ? 'signed out' : 'disabled' : 'used up'}`).join(', ') : null,
      poolEmpty: fillFirst ? routed?.emptyAt ?? null : empty ? empty.t : null,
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
    const unknown = view.filter((x) => x.kind === "unknown");
    const whys = (xs) => xs.map((x) => x.why).join("; ");
    const resets = view.map(({ acct, b }) => ({ acct, at: ms(acct.weekly.reset_at), gain: b?.next_reset?.pct ?? null,
      projected: b?.next_reset?.projected ?? false })).filter((x) => Number.isFinite(x.at) && x.at > now).sort((a, b) => a.at - b.at);
    const next = resets[0];
    const nextReset = next ? { gain: next.gain === null ? null : "+" + r0(next.gain) + "%", value: dayHm(next.at),
      sub: `${next.acct.label}, in ${span(next.at - now)}` + (next.gain !== null && !next.projected ? ", at today's level" : "") }
      : { gain: null, value: "Unknown", sub: "no reset time reported" };
    if (o.burnFailed) return { poolEmpty: { value: "Unknown", sub: failed }, firstEmpty: { value: "Unknown", sub: failed },
      nextReset, burn: { value: "Unknown", sub: failed } };

    if (pool && pool.fillFirst && !o.partial) {
      const reason = pool.demand === null ? 'Pool demand unknown' : 'derived from fill-first routing, hub order';
      const emptyReason = reason + pool.notes.filter(n=>n.includes(' cooling until ')).map(n=>'; '+n).join('');
      const first = pool.routes && models.map(m=>({m, p:pool.routes[m.acct.credential].pts.find(p=>p.v>=100)}))
        .filter(x=>x.p).sort((a,b)=>a.p.t-b.p.t)[0];
      const gain = next ? next.acct.weekly.pct >= 100 ? 100
        : valueAt(pool.resetRoutes?.[next.acct.credential]?.pts,next.at,'before') : null;
      return { poolEmpty: pool.unavailable ? {value:'Now',sub:pool.unavailable}
          : pool.demand === null ? {value:'Unknown',sub:emptyReason}
          : pool.poolEmpty ? {value:pool.poolEmpty <= now ? 'Now' : dayHm(pool.poolEmpty),sub:emptyReason}
          : {value:'Not by '+dayDate(T1),sub:emptyReason},
        firstEmpty:first ? {value:first.p.t <= now ? 'Now' : dayHm(first.p.t),sub:first.m.acct.label+'; '+reason}
          : {value:pool.demand === null ? 'Unknown' : 'Not by '+dayDate(T1),sub:reason},
        nextReset:{...nextReset,gain:gain === null ? null : '+'+r0(gain)+'%',sub:nextReset.sub+'; '+reason},
        burn:{value:pool.demand === null ? 'Unknown' : r1(pool.demand)+'%/h',sub:'combined measured demand; '+reason} };
    }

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
    // A long lookback some account's readings do not fill says so, per account.
    const short = known.map((x) => [x.acct.label, paceCoverage(x.b)]).filter(([, w]) => w).map(([l, w]) => `${l}: ${w}`);
    const burn = known.length ? { value: r1(known.reduce((a, x) => a + x.b.per_hour, 0)) + "%/h",
      sub: [known.length === view.length ? (view.length === 1 ? "one account" : view.length === 2 ? "both accounts together" : "all accounts together")
        : whys(view.filter((x) => !known.includes(x))), ...short].join("; ") }
      : { value: "Unknown", sub: whys(view) };
    return { poolEmpty, firstEmpty, nextReset, burn };
  }

  // Each lab's mark, drawn at the text size beside its name, the SAME marks and colours as BrainBar (BrainLayer repo):
  // Claude, Codex (OpenAI) and Grok Build (key `cursor`, the cube mark T3 Code draws for it) are NDProvider's path strings from brain-bar/Sources/BrainBar/NewDesign/NDProviderIcons.swift
  // (T3 Code's harness icons, MIT), with their own viewBoxes and fill rules, in the lab colour (BrainBar's dark harness colours).
  // Antigravity is NDProvider.antigravity (BrainLayer, Apache-2.0), as BrainBar draws a running Antigravity (commit ab9b7c44d):
  // a blue linear base under three soft radial lobes (green, red, yellow), clipped to the arch, in 24-unit viewBox coordinates.
  // Kiro is its own logo (BrainLayer landing/logos/kiro.svg, byte-identical to kiro.dev/icon.svg): a white ghost on the purple tile.
  // Kiro has no quota card any more; Spend still draws its mark beside its historical use.
  const MARKS = {
    claude: { box: "0 0 256 257", evenOdd: false, d: "m 50.228 170.321 50.357 -28.257 .843 -2.463 -.843 -1.361 h -2.462 l -8.426 -.518 -28.775 -.778 -24.952 -1.037 -24.175 -1.296 -6.092 -1.297 L 0 125.796 l .583 -3.759 5.12 -3.434 7.324 .648 16.202 1.101 24.304 1.685 17.629 1.037 26.118 2.722 h 4.148 l .583 -1.685 -1.426 -1.037 -1.101 -1.037 -25.147 -17.045 -27.22 -18.017 -14.258 -10.37 -7.713 -5.25 -3.888 -4.925 -1.685 -10.758 7 -7.713 9.397 .649 2.398 .648 9.527 7.323 20.35 15.75 L 94.817 91.9 l 3.889 3.24 1.555 -1.102 .195 -.777 -1.75 -2.917 -14.453 -26.118 -15.425 -26.572 -6.87 -11.018 -1.814 -6.61 c -.648 -2.723 -1.102 -4.991 -1.102 -7.778 l 7.972 -10.823 L 71.42 0 82.05 1.426 l 4.472 3.888 6.61 15.101 10.694 23.786 16.591 32.34 4.861 9.592 2.592 8.879 .973 2.722 h 1.685 v -1.556 l 1.36 -18.211 2.528 -22.36 2.463 -28.776 .843 -8.1 4.018 -9.722 7.971 -5.25 6.222 2.981 5.12 7.324 -.713 4.73 -3.046 19.768 -5.962 30.98 -3.889 20.739 h 2.268 l 2.593 -2.593 10.499 -13.934 17.628 -22.036 7.778 -8.749 9.073 -9.657 5.833 -4.601 h 11.018 l 8.1 12.055 -3.628 12.443 -11.342 14.388 -9.398 12.184 -13.48 18.147 -8.426 14.518 .778 1.166 2.01 -.194 30.46 -6.481 16.462 -2.982 19.637 -3.37 8.88 4.148 .971 4.213 -3.5 8.62 -20.998 5.184 -24.628 4.926 -36.682 8.685 -.454 .324 .519 .648 16.526 1.555 7.065 .389 h 17.304 l 32.21 2.398 8.426 5.574 5.055 6.805 -.843 5.184 -12.962 6.611 -17.498 -4.148 -40.83 -9.721 -14 -3.5 h -1.944 v 1.167 l 11.666 11.406 21.387 19.314 26.767 24.887 1.36 6.157 -3.434 4.86 -3.63 -.518 -23.526 -17.693 -9.073 -7.972 -20.545 -17.304 h -1.36 v 1.814 l 4.73 6.935 25.017 37.59 1.296 11.536 -1.814 3.76 -6.481 2.268 -7.13 -1.297 -14.647 -20.544 -15.1 -23.138 -12.185 -20.739 -1.49 .843 -7.194 77.448 -3.37 3.953 -7.778 2.981 -6.48 -4.925 -3.436 -7.972 3.435 -15.749 4.148 -20.544 3.37 -16.333 3.046 -20.285 1.815 -6.74 -.13 -.454 -1.49 .194 -15.295 20.999 -23.267 31.433 -18.406 19.702 -4.407 1.75 -7.648 -3.954 .713 -7.064 4.277 -6.286 25.47 -32.405 15.36 -20.092 9.917 -11.6 -.065 -1.686 h -.583 L 44.07 198.125 l -12.055 1.555 -5.185 -4.86 .648 -7.972 2.463 -2.593 20.35 -13.999 -.064 .065 Z" },
    codex: { box: "100 100 411 411", evenOdd: true, d: "M 252.794 108.802 C 289.191 99.0484 326.265 110.305 351.148 135.135 C 385.113 126.072 422.85 134.862 449.492 161.505 C 476.136 188.149 484.925 225.888 475.862 259.85 V 259.854 C 500.696 284.735 511.95 321.81 502.198 358.207 C 492.447 394.602 464.161 421.084 430.215 430.217 C 421.083 464.162 394.603 492.448 358.206 502.199 C 321.812 511.951 284.734 500.693 259.852 475.864 C 225.887 484.927 188.15 476.137 161.507 449.495 C 134.864 422.851 126.073 385.111 135.136 351.149 C 110.304 326.266 99.0496 289.192 108.801 252.795 C 118.552 216.4 146.84 189.918 180.784 180.785 C 189.917 146.841 216.396 118.553 252.794 108.802 Z M 374.292 407.145 C 374.292 411.271 372.092 415.086 368.517 417.148 L 283.723 466.102 C 302.487 480.585 327.555 486.459 352.217 479.852 C 386.997 470.532 410.068 439.312 410.555 405.006 V 317.717 C 410.555 315.08 409.125 312.621 406.843 311.303 L 374.292 292.509 V 407.145 Z M 251.868 415.897 C 248.296 417.959 243.893 417.959 240.317 415.897 L 155.526 366.942 C 152.366 390.436 159.811 415.08 177.866 433.136 H 177.863 C 203.325 458.594 241.896 462.962 271.85 446.232 L 347.449 402.586 C 349.735 401.268 351.148 398.8 351.148 396.163 V 358.579 L 251.868 415.897 Z M 368.602 220.628 C 366.319 219.309 363.474 219.318 361.191 220.637 L 328.641 239.431 L 427.921 296.749 C 431.496 298.811 433.697 302.627 433.697 306.752 V 404.661 C 455.622 395.654 473.244 376.881 479.851 352.218 C 489.169 317.442 473.668 281.85 444.201 264.274 L 368.602 220.628 Z M 177.303 206.34 C 155.377 215.348 137.756 234.122 131.148 258.783 C 121.832 293.561 137.331 329.153 166.799 346.727 L 242.398 390.373 C 244.68 391.692 247.525 391.684 249.807 390.366 L 282.357 371.572 L 183.078 314.253 C 179.504 312.189 177.303 308.375 177.303 304.251 V 206.34 Z M 259.849 279.145 V 331.858 L 305.5 358.213 L 351.15 331.858 V 279.145 L 305.5 252.789 L 259.849 279.145 Z M 327.276 144.9 C 308.512 130.418 283.445 124.543 258.782 131.15 C 224.002 140.471 200.931 171.691 200.445 205.995 V 293.286 C 200.445 295.923 201.875 298.381 204.158 299.7 L 236.707 318.493 V 203.856 C 236.707 199.731 238.909 195.916 242.483 193.853 L 327.276 144.9 Z M 433.137 177.867 C 407.675 152.407 369.103 148.038 339.149 164.769 L 263.55 208.415 C 261.265 209.734 259.852 212.202 259.852 214.838 V 252.423 L 359.132 195.105 C 362.703 193.041 367.108 193.041 370.682 195.105 L 455.473 244.06 C 458.635 220.567 451.189 195.922 433.135 177.867 H 433.137 Z" },
    cursor: { box: "0 0 466.73 532.09", evenOdd: false, d: "M 457.43 125.94 L 244.42 2.96 c -6.84 -3.95 -15.28 -3.95 -22.12 0 L 9.3 125.94 c -5.75 3.32 -9.3 9.46 -9.3 16.11 v 247.99 c 0 6.65 3.55 12.79 9.3 16.11 l 213.01 122.98 c 6.84 3.95 15.28 3.95 22.12 0 l 213.01 -122.98 c 5.75 -3.32 9.3 -9.46 9.3 -16.11 v -247.99 c 0 -6.65 -3.55 -12.79 -9.3 -16.11 h -.01 Z M 444.05 151.99 l -205.63 356.16 c -1.39 2.4 -5.06 1.42 -5.06 -1.36 v -233.21 c 0 -4.66 -2.49 -8.97 -6.53 -11.31 L 24.87 145.67 c -2.4 -1.39 -1.42 -5.06 1.36 -5.06 h 411.26 c 5.84 0 9.49 6.33 6.57 11.39 h -.01 Z" },
    antigravity: { box: "0 0 24 24", evenOdd: false, d: "M 21.751 22.607 c 1.34 1.005 3.35 .335 1.508 -1.508 C 17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74 .815 21.1 c -2.01 2.009 .167 2.511 1.507 1.506 5.192 -3.517 4.857 -9.714 9.715 -9.714 4.857 0 4.522 6.197 9.714 9.715 z" },
    kiro: { box: "0 0 1200 1200", tile: "#9046FF", ghost: "M398.554 818.914C316.315 1001.03 491.477 1046.74 620.672 940.156C658.687 1059.66 801.052 970.473 852.234 877.795C964.787 673.567 919.318 465.357 907.64 422.374C827.637 129.443 427.623 128.946 358.8 423.865C342.651 475.544 342.402 534.18 333.458 595.051C328.986 625.86 325.507 645.488 313.83 677.785C306.873 696.424 297.68 712.819 282.773 740.645C259.915 783.881 269.604 867.113 387.87 823.883L399.051 818.914H398.554Z",
      eyes: ["M636.123 549.353C603.328 549.353 598.359 510.097 598.359 486.742C598.359 465.623 602.086 448.977 609.293 438.293C615.504 428.852 624.697 424.131 636.123 424.131C647.555 424.131 657.492 428.852 664.447 438.541C672.398 449.474 676.623 466.12 676.623 486.742C676.623 525.998 661.471 549.353 636.375 549.353H636.123Z",
        "M771.24 549.353C738.445 549.353 733.477 510.097 733.477 486.742C733.477 465.623 737.203 448.977 744.41 438.293C750.621 428.852 759.814 424.131 771.24 424.131C782.672 424.131 792.609 428.852 799.564 438.541C807.516 449.474 811.74 466.12 811.74 486.742C811.74 525.998 796.588 549.353 771.492 549.353H771.24Z"] },
  };
  /** Antigravity's logo colours (BrainBar ab9b7c44d): the blue base and the three lobes as [colour, cx, cy, r]. */
  const ANTIGRAVITY_BASE = ["#5A9BFF", "#3186FF"];
  const ANTIGRAVITY_LOBES = [["#00B95C", 3.5, 11, 8.5], ["#FC413D", 20.5, 9, 8.5], ["#FBBC04", 11, 1.5, 7.5]];
  let markSeq = 0; // each Antigravity mark gets its own gradient ids: a card hidden by the lab filter must not own a shared one
  /** A lab's mark as inline SVG, or a neutral rounded square for a lab without one (never an invented brand mark). */
  function markSvg(id) {
    const m = MARKS[id];
    if (!m) return '<svg class="lab-mark" viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="5" fill="currentColor"/></svg>';
    if (m.tile) return `<svg class="lab-mark" viewBox="${m.box}" aria-hidden="true"><rect width="1200" height="1200" rx="260" fill="${m.tile}"/>` +
      `<path d="${m.ghost}" fill="#FFFFFF"/>${m.eyes.map((d) => `<path d="${d}" fill="#000000"/>`).join("")}</svg>`;
    const rule = m.evenOdd ? "evenodd" : "nonzero";
    if (id !== "antigravity") return `<svg class="lab-mark" viewBox="${m.box}" fill="currentColor" fill-rule="${rule}" aria-hidden="true"><path d="${m.d}"/></svg>`;
    const k = `agy${++markSeq}`, stop = (c, o) => `<stop offset="${o}" stop-color="${c}"${o ? ' stop-opacity="0"' : ""}/>`;
    return `<svg class="lab-mark" viewBox="${m.box}" aria-hidden="true"><defs><clipPath id="${k}-arch"><path d="${m.d}" clip-rule="${rule}"/></clipPath>` +
      `<linearGradient id="${k}-base" gradientUnits="userSpaceOnUse" x1="12" y1="8" x2="12" y2="23"><stop offset="0" stop-color="${ANTIGRAVITY_BASE[0]}"/><stop offset="1" stop-color="${ANTIGRAVITY_BASE[1]}"/></linearGradient>` +
      ANTIGRAVITY_LOBES.map(([c, x, y, r], i) => `<radialGradient id="${k}-l${i}" gradientUnits="userSpaceOnUse" cx="${x}" cy="${y}" r="${r}">${stop(c, 0)}${stop(c, 1)}</radialGradient>`).join("") +
      `</defs><g clip-path="url(#${k}-arch)"><rect width="24" height="24" fill="url(#${k}-base)"/>` +
      ANTIGRAVITY_LOBES.map((_, i) => `<rect width="24" height="24" fill="url(#${k}-l${i})"/>`).join("") + `</g></svg>`;
  }

  // ---------- other providers ----------
  // The providers with a quota reading, by the names a person sees. `cursor` stays the key (cache, history, colours);
  // the product is Grok Build. Kiro is retired as a quota provider: it never had a reading.
  const VENDOR_IDS = [["codex", "Codex", "--codex"], ["cursor", "Grok Build", "--cursor"], ["antigravity", "Antigravity", "--antigravity"]];
  const VENDOR_NAMES = Object.fromEntries(VENDOR_IDS.map(([id, name]) => [id, name]));
  /** GET /api/tools rows (today's live source, read over ssh from the M4) in /api/vendors' documented shape. */
  function vendorsFromTools(data, now) {
    const vendors = {};
    for (const [id] of VENDOR_IDS) {
      const r = (data.rows || []).find((x) => x.tool === id);
      const why = r && r.why ? r.why : r ? null : "Not in the M4's usage file";
      vendors[id] = { name: VENDOR_NAMES[id], pct: r ? r.pct : null, window: r ? r.window : null,
        resets_at: r ? r.resets_at : null, observed_at: r ? r.observed_at : null,
        windows: r?.windows, kind: r?.kind,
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
  /** A limit's period, from what the provider reports: its length ("5h", "7d", "14d", "43199m") when it has one, else
   * its kind ("monthly"). The length wins: T3 Code calls every Grok Build billing cycle "monthly", whatever it lasts. A
   * cycle of 28 to 31 days is a month. Unknown is null, never a guess. */
  function period(w) {
    const kind = w && w.kind, win = w && w.window ? String(w.window) : "";
    const n = /^(\d+)([mhd])$/.exec(win), mins = n ? +n[1] * { m: 1, h: 60, d: 1440 }[n[2]] : NaN;
    if (mins > 0) {
      if (mins === 300) return "5h";
      if (mins === 10080) return "week";
      if (mins >= 28 * 1440 - 60 && mins <= 31 * 1440 + 60) return "month";
      if (mins === 1440) return "day";
      return mins % 1440 === 0 ? mins / 1440 + "d" : mins % 60 === 0 ? mins / 60 + "h" : null;
    }
    if (kind === "weekly" || win === "weekly") return "week";
    if (kind === "monthly" || win === "monthly") return "month";
    if (win === "daily") return "day";
    return kind === "session" || win === "session" ? "session" : null;
  }
  const PERIOD_NAMES = { "5h": "5-hour", week: "Weekly", month: "Monthly", day: "Daily", session: "Session" };
  /** What a window covers beyond its period, for the providers with more than one limit of the same length. Grok Build's
   * pools as T3 Code describes them: the whole plan; Grok, Composer and Auto; third-party models. */
  const WINDOW_PARTS = { totalPercentUsed: "all models", autoPercentUsed: "Grok, Composer & Auto", apiPercentUsed: "other models" };
  /** Grok Build's allowances in T3 Code's order, by the names the breakdown gives them. */
  const ALLOWANCES = [["totalPercentUsed", "All models (plan total)"], ["autoPercentUsed", "Grok, Composer & Auto"], ["apiPercentUsed", "Other models"]];
  /** A limit's name, as a column head: "5-hour limit", "Weekly limit", "Monthly credit limit", "14-day limit",
   * "Monthly limit, Grok, Composer & Auto". */
  function limitName(w) {
    const p = period(w), base = PERIOD_NAMES[p] || (p ? p.replace(/h$/, "-hour").replace(/d$/, "-day") : "Usage");
    if (w && w.id === "individual") return base + " credit limit";
    return base + " limit" + (w && WINDOW_PARTS[w.id] ? ", " + WINDOW_PARTS[w.id] : "");
  }
  /** Longest period first, as Claude's and Antigravity's columns run (month, days, week, day, hours, session, unknown). */
  const periodRank = (w) => {
    const p = period(w), n = /^(\d+)([hd])$/.exec(p || "");
    const mins = { month: 43200, week: 10080, day: 1440, session: 0.5 }[p] ?? (n ? +n[1] * (n[2] === "d" ? 1440 : 60) : -1);
    return -mins;
  };
  /** Grok Build: the plan total equals its one reported contributing allowance (Grok, Composer & Auto) in every fact the
   * card shows: the exact reading, the cycle's length and kind, and the same known reset. Only then is it the same figure
   * twice. With a third-party allowance reported the total is a sum of two, so equal numbers are a coincidence. */
  function totalIsAuto(lab, windows) {
    if (lab.id !== "cursor") return null;
    const of = (id) => windows.find((w) => w.id === id);
    const total = of("totalPercentUsed"), auto = of("autoPercentUsed");
    return total && auto && !of("apiPercentUsed") && Number.isFinite(total.pct) && total.pct === auto.pct && total.window
      && total.window === auto.window && (total.kind ?? null) === (auto.kind ?? null) && Number.isFinite(ms(total.resets_at))
      && ms(total.resets_at) === ms(auto.resets_at) ? total : null;
  }
  /** A passed reset refills this allowance, even if the old measurement is stale. Roll only a reported fixed
   * length: "monthly" and "session" alone do not tell us when the next reset is. Never substitute a week. */
  function windowMeter(lab, w, now, observed = lab.read) {
    // An observation more than a minute ahead (beyond clock skew, as in vendorMeter) cannot establish either a measurement or an inferred refill.
    if (Number.isFinite(observed) && observed > now + MIN) return { pct: null, state: "not-current" };
    const reset = ms(w.resets_at);
    if (Number.isFinite(reset) && reset <= now) {
      const n = /^(\d+)([mhd])$/.exec(String(w.window || ""));
      const length = n ? +n[1] * { m: MIN, h: H, d: D }[n[2]]
        : { weekly: 7 * D, daily: D }[w.window] || (w.kind === "weekly" ? 7 * D : null);
      const next = length > 0 ? reset + (Math.floor((now - reset) / length) + 1) * length : NaN;
      const known = Number.isFinite(next) && next > now && next <= 8.64e15;
      return { pct: 0, state: "inferred-full", basis: "inferred", reset_at: known ? new Date(next).toISOString() : null,
        words: "100% left · inferred from reset" + (known ? "" : "; next reset unknown (window length not reported)") };
    }
    return lab.stale ? { pct: null, state: "not-current" }
      : { pct: Number.isFinite(w.pct) ? Math.max(0, Math.min(100, w.pct)) : null, reset_at: w.resets_at, state: "fresh", basis: "measured", source: "vendor" };
  }
  /** The limits a provider's row shows, as [{head, short, m, ids}], longest period first: every window Codex and Grok Build
   * report, else its one binding meter. A window past its own reset is full, explicitly inferred; a
   * reading that is not current keeps its columns with no number. A reported 0% is a reading like any other. `short` is
   * the phone label when every limit shares one period, which the group head then names. `ids` are the reported windows
   * the tile stands for: Grok Build's plan total that only repeats its sole allowance shares that allowance's tile. */
  function vendorLimits(lab, r, now) {
    const all = (lab.id === "codex" || lab.id === "cursor") && r && Array.isArray(r.windows)
      ? r.windows.map((w, i) => [w, i]).sort(([a, i], [b, j]) => periodRank(a) - periodRank(b) || i - j).map(([w]) => w) : [];
    const same = totalIsAuto(lab, all), windows = all.filter((w) => w !== same);
    const one = windows.length > 1 && windows.every((w) => period(w) && period(w) === period(windows[0]) && WINDOW_PARTS[w.id]);
    if (windows.length) return windows.map((w) => ({ head: limitName(w), window: w.window ?? null,
      ids: same && w.id === "autoPercentUsed" ? [w.id, same.id] : [w.id],
      ...(one ? { short: WINDOW_PARTS[w.id].charAt(0).toUpperCase() + WINDOW_PARTS[w.id].slice(1), period: PERIOD_NAMES[period(w)] } : {}),
      m: windowMeter(lab, w, now, ms(r.observed_at)) }));
    const reset_at = Number.isFinite(lab.reset) ? new Date(lab.reset).toISOString() : null;
    return [{ head: limitName({ window: lab.window, kind: lab.kind }), window: lab.window ?? null, ids: [],
      m: lab.stale || lab.used === null ? { pct: null, state: "not-current" } : { pct: lab.used, reset_at, state: "fresh", basis: "measured", source: "vendor" } }];
  }
  /** The tile the card's tightest-limit statistics and forecast belong to: the allowance the card binds, by its length,
   * exact reading and reset. Equal readings of one length are ordered as the server's bindingWindow orders them: the later
   * reset first, a missing reset last, ties in reported order. Never "within a minute": a tile resetting 30 s earlier is
   * another allowance. */
  function boundLimit(lab, limits) {
    const at = (l) => ms(l.m.reset_at) || 0;
    const measured = limits.filter((l) => l.m.state === "fresh" && l.m.basis === "measured");
    const equal = measured.filter((l) => l.window === lab.window && l.m.pct === lab.used)
      .map((l, i) => [l, i]).sort(([a, i], [b, j]) => at(b) - at(a) || i - j).map(([l]) => l);
    return equal[0] || (measured.length === 1 && limits.length === 1 ? measured[0] : null);
  }
  /** The chart legend's name for the drawn line: the one limit's period; with several, the tightest one, and for Grok Build
   * which allowance that is (two allowances of one length can bind in turn). */
  function chartLegend(lab, limits, bound) {
    if (limits.length === 1) return limits[0].head.replace(/ limit.*/, "");
    const part = lab.id === "cursor" && bound && /, (.+)$/.exec(bound.head);
    return part ? `Tightest limit, ${part[1]}` : "Tightest limit";
  }
  /** Grok Build's breakdown: each allowance T3 Code can report, by name, with its own reading, reset and state. One it
   * did not report is "not-reported", never a zero. Empty when the reading carries no allowances at all. */
  function allowanceRows(lab, r, now) {
    if (lab.id !== "cursor" || !r || !Array.isArray(r.windows) || !r.windows.length) return [];
    return ALLOWANCES.map(([id, name]) => {
      const w = r.windows.find((x) => x.id === id);
      if (!w) return { id, name, pct: null, reset_at: null, window: null, state: "not-reported" };
      const m = windowMeter(lab, w, now, ms(r.observed_at));
      return { id, name, pct: m.pct, reset_at: m.state === "inferred-full" ? m.reset_at : w.resets_at ?? null, window: w.window ?? null, state: m.state, words: m.words };
    });
  }
  /** "40.39%": the breakdown's precision, two decimals, so readings the tiles round alike still read apart. */
  const pct2 = (n) => `${Math.round(n * 100) / 100}%`;
  /** The breakdown under Grok Build's meters: a disclosure listing every allowance by name, kept open across re-renders. */
  function allowancesHtml(lab, r, now, open = false) {
    const list = allowanceRows(lab, r, now);
    if (!list.length) return "";
    const folded = vendorLimits(lab, r, now).some((l) => l.ids.length > 1);
    const reported = list.filter((a) => a.state !== "not-reported").length;
    const item = (a) => {
      const z = ms(a.reset_at), reset = Number.isFinite(z) ? (z > now ? `resets ${fullDay(z)} · in ${span(z - now)}` : `reset ${fullDay(z)}`) : "reset time unknown";
      const value = a.state === "fresh" || a.state === "inferred-full" ? `<b>${pct2(100 - a.pct)} left</b>` : `<b class="none">${a.state === "not-reported" ? "Not reported"
        : "Not current"}</b>`;
      const sub = a.state === "not-reported" ? "Grok Build sent no reading for it" : (a.state === "inferred-full" ? esc(inferenceWords(a)) + (Number.isFinite(z) ? "; " + esc(reset) : "") : esc(reset)) + (a.window ? `, ${esc(cycleWords(a.window))} cycle` : "");
      return `<div class="allowance ${a.state}"><dt>${esc(a.name)}</dt><dd>${value} <span class="sub">${sub}</span></dd></div>`;
    };
    return `<details class="allowances"${open ? " open" : ""}><summary data-focus="allowances:${esc(lab.id)}">Allowances (${reported} of ${list.length} reported)</summary>
      ${folded ? `<p class="allowances-note">The plan total reads the same as Grok, Composer &amp; Auto, so the meter shows it once.</p>` : ""}
      <dl>${list.map(item).join("")}</dl></details>`;
  }
  /** A cycle's length in words: "7-day", "30-day", "5-hour". */
  const cycleWords = (win) => {
    const n = /^(\d+)([mhd])$/.exec(String(win)), mins = n ? +n[1] * { m: 1, h: 60, d: 1440 }[n[2]] : NaN;
    return !(mins > 0) ? String(win) : mins % 1440 === 0 || mins > 2 * 1440 ? `${Math.round(mins / 1440)}-day` : mins % 60 === 0 ? `${mins / 60}-hour` : `${mins}-minute`;
  };
  /** The words after a headline percentage: "left this month". */
  const windowWords = (w) => ({ "5h": "in this 5-hour window", week: "this week", month: "this month", day: "today" })[period(w)]
    || "in this window";


  /** Drain per hour: the points the line rose within each hour (a reset's drop is not drain). An hour touching a gap in
   * the readings has no drain point: nothing was read then. */
  function drain(pts, from, to, gaps) {
    const out = [];
    if (!pts || pts.length < 2) return out;
    const start = Math.max(from, Math.ceil(pts[0].t / H) * H), end = Math.min(to, pts[pts.length - 1].t);
    for (let h = start; h + H <= end + 1; h += H) {
      if (gaps && gaps.some((g) => h < g.to && h + H > g.from)) continue;
      const inside = pts.filter((p) => p.t > h && p.t < h + H);
      const seq = [{ v: valueAt(pts, h, "after") }, ...inside, { v: valueAt(pts, h + H, "before") }];
      let up = 0;
      for (let i = 1; i < seq.length; i++) if (seq[i].v !== null && seq[i - 1].v !== null && seq[i].v > seq[i - 1].v) up += seq[i].v - seq[i - 1].v;
      out.push({ t: h + H / 2, v: r1(up) });
    }
    return out;
  }

  /** Runway: how long this meter lasts at its pace, through its resets, up to `horizonDays`. A used-up meter is
   * empty now, whatever the pace, by the server's `outlook` rule: 100% until its reset, or a fresh reading Claude refused. */
  function runway(m, b, now, horizonDays = 14) {
    if (m && m.state === "inferred-full") return {value:"100% left · inferred", sub:"Full; resets " + dayHm(ms(m.reset_at))};
    if (!m || m.pct === null) return { value: "Unknown", sub: "no reading" };
    const reset = ms(m.reset_at);
    const sub = Number.isFinite(reset) ? "Resets " + dayHm(reset) : "Reset time unknown";
    if (!(reset <= now) && (m.pct >= 100 || (m.state === "fresh" && m.status === "rejected")))
      return { value: "Empty now", sub, at: now };
    if (!b || b.per_hour === null || b.per_hour === undefined) return { value: "Pace unknown", sub };
    const p = projection({ t: ms(m.observed_at), v: m.pct }, b.per_hour, reset, now + horizonDays * D);
    const empty = p.pts.find((q) => q.v >= 100 && q.t >= now);
    return empty ? { value: empty.t <= now ? "Empty now" : span(empty.t - now), sub, at: empty.t }
      : { value: `Over ${horizonDays} days`, sub, at: Infinity };
  }

  /** Secondary line for a meter whose unchanged value is proved by the overview request count. */
  const inferenceWords = (m) => (m.words || "inferred from reset").replace(/^100% left · /, "");
  function heldWords(m) { return m && (m.state === "held" || m.state === "inferred-full") ? m.words : null; }

  // ---------- the chart's one-line tooltip ----------
  /** "Wed 18:19 · 48% left · projected · 49% at the 24 h pace". `v24` null on a projected point: that pace is unavailable. */
  /**
   * A held meter (the hub proved no request reached the account since its reading) keeps that level until now. The run
   * starts on the real reading and ends at now, its reset or the chart's end, whichever is first; % used. Null otherwise.
   */
  function heldRun(m, now, T1) {
    const from = ms(m && m.observed_at), reset = ms(m && m.reset_at);
    if (!m || m.state !== "held" || m.pct === null || !Number.isFinite(from)) return null;
    const to = Math.min(now, T1, Number.isFinite(reset) ? reset : Infinity);
    return to > from ? [{ t: from, v: m.pct }, { t: to, v: m.pct }] : null;
  }
  /** The tooltip over a held run: the level, and since when it is known to be unchanged. */
  const heldTip = (t, v, since, drainMode) => drainMode ? `${dayHm(t)} · 0%/h drain · held, no requests since ${dayHm(since)}`
    : `${dayHm(t)} · ${r0(v)}% left · held, unchanged since ${dayHm(since)}`;

  function tipText(t, v, past, drainMode, v24, predicted, second = true) {
    const word = drainMode ? "%/h drain" : "% left";
    let text = `${dayHm(t)} · ${r0(v * 10) / 10 === r0(v) ? r0(v) : r1(v)}${word}`;
    if (past) return text;
    // The usual-week line has no second pace to compare: it says what it is instead.
    if (predicted) return text + " · " + predicted;
    text += " · projected";
    // At the 24 h lookback the line already is the 24 h pace.
    if (!second) return text;
    return text + (v24 === null || v24 === undefined ? " · 24 h pace unavailable"
      : ` · ${drainMode ? r1(v24) : r0(v24)}${drainMode ? "%/h" : "%"} at the 24 h pace`);
  }

  // ---------- loading ----------
  /** A GET with a deadline: a request that hangs rejects after `deadline` ms instead of holding the loader forever. */
  async function timedJSON(fetchFn, path, deadline, refresh = false, signal) {
    const ctl = !signal && typeof AbortController === "function" ? new AbortController() : null;
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => { if (ctl) ctl.abort(); reject(new Error("deadline")); }, deadline); });
    try {
      const headers = { Accept: "application/json" };
      if (refresh) headers["X-Tokenlayer-Refresh"] = "1";
      const r = await Promise.race([fetchFn(path, { headers, signal: signal ?? ctl?.signal }), late]);
      const body = await Promise.race([r.json().catch(() => ({})), late]);
      return { status: r.status, ok: r.ok, body, stale: r.headers?.get("X-Tokenlayer-Data-Stale") ?? null };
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
    const pool = models.length && !head.missing.length ? poolModel(models, rng.now, rng.T1, data.routing) : null;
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
    for (const { acct, lines } of models) {
      if (pool.fillFirst) { steps.push(...(pool.routes?.[acct.credential]?.resets || [])); continue; }
      const w = lines.find((l) => l.key === "weekly");
      const known = w.burn && w.burn.per_hour !== null && w.burn.per_hour !== undefined;
      const start = w.meter.pct === null ? null : { t: pool.split, v: w.meter.pct };
      const p = start && projection(start, known ? w.burn.per_hour : 0, ms(w.meter.reset_at), rng.T1);
      if (p) steps.push(...p.resets);
    }
    const recUsed = pool.rec.map(({ t, v }) => ({ t, v })), projUsed = pool.proj.map(({ t, v }) => ({ t, v }));
    // The pool starts when every account has a level. Earlier individual readings may still exist.
    const first = recUsed[0]?.t;
    // Match weeklyGaps: only current account weeks can contribute a leading gap.
    const resets = accounts.filter(a => a.weekly.state !== "stale" && a.weekly.state !== "none")
      .map(a => ms(a.weekly.reset_at)).filter(reset => reset > rng.now);
    const from = Math.max(rng.T0, Math.min(...resets) - 7 * D);
    const gaps = models.length > 1 && first > from
      ? [{ from, to: first, label: "No combined readings" }] : [];
    const dRec = drain(recUsed, rng.T0, pool.split), dProj = drain(projUsed, pool.split, rng.T1);
    return { ...out, steps,
      chart: { gaps, remaining: { rec: toLeft(recUsed, pool.cap), inferred:pool.inferred ? toLeft(pool.inferred,pool.cap) : null, proj: toLeft(projUsed, pool.cap), proj24: pool.proj24 ? toLeft(pool.proj24, pool.cap) : null },
        drain: { rec: dRec, proj: dProj, proj24: pool.proj24 ? drain(pool.proj24, pool.split, rng.T1) : null },
        drainCap: Math.max(2, Math.ceil(Math.max(0, ...dRec.map((p) => p.v), ...dProj.map((p) => p.v)) / 2) * 2) } };
  }
  // Drops of at most 0.5 percentage points are source rounding, not resets.
  const VENDOR_ROUNDING = 0.5;
  /** Readings further apart than this are a gap: the collector was not reading (the pace never bridges one either). */
  const VENDOR_GAP = 2 * H;
  /** Where readings stopped for longer than VENDOR_GAP, as [{from, to}] between the readings either side. */
  function readingGaps(rows) {
    const t = rows.map((r) => ms(r.read_at)).filter(Number.isFinite).sort((a, b) => a - b);
    const out = [];
    for (let i = 1; i < t.length; i++) if (t[i] - t[i - 1] > VENDOR_GAP) out.push({ from: t[i - 1], to: t[i] });
    return out;
  }
  /** "20:00–01:55"; when the gap began more than a day before `now`, with its day, and the end's day when it differs. */
  function gapWords(g, now) {
    if (now - g.from <= D) return hm(g.from) + "–" + hm(g.to);
    return dayHm(g.from) + "–" + (dayDate(g.from) === dayDate(g.to) ? hm(g.to) : dayHm(g.to));
  }
  const exactGapTime = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", day: "numeric",
    month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
    fractionalSecondDigits: 3, hourCycle: "h23" });
  const exactGapWords = (g) => `${exactGapTime.format(g.from)} to ${exactGapTime.format(g.to)} (Israel time)`;

  // The server sends only raw discontinuities and each window's last retained reading.
  // The current reading can arrive before the collector stores it.
  function chartCoverage(r, rows, obs, reading) {
    if (!Array.isArray(r?.history_coverage))
      return { gaps: readingGaps(reading ? [...rows, { read_at: r.observed_at }] : rows), rows };
    const gaps = [], points = new Map(rows.map((row) => [ms(row.read_at), row]));
    const add = (t, pct, reset_at) => {
      if (!points.has(t) && Number.isFinite(pct))
        points.set(t, { read_at: new Date(t).toISOString(), pct, reset_at });
    };
    const recordedTimes = rows.map(row => ms(row.read_at));
    for (const edge of r.history_coverage) {
      if (edge.window !== r.window || !Number.isFinite(edge.from)) continue;
      const to = edge.to || (reading ? obs : NaN);
      if (!(to <= obs && to - edge.from > VENDOR_GAP)) continue;
      // If the two queries straddled an insert, a confirmed hourly reading can split the proposed gap.
      const times = [edge.from, ...recordedTimes.filter(t => t > edge.from && t < to), to];
      for (let i = 1; i < times.length; i++) {
        const from = times[i - 1], end = times[i];
        if (end - from <= VENDOR_GAP) continue;
        gaps.push({ from, to:end });
        if (from === edge.from) add(from, edge.from_pct, edge.from_reset);
        if (end === edge.to) add(end, edge.to_pct, edge.to_reset);
      }
    }
    return { gaps, rows: [...points.values()].sort((a, b) => ms(a.read_at) - ms(b.read_at)) };
  }
  /** A line's points split where a gap runs between two of them, so the chart draws a break there, not a straight line. */
  function segments(pts, gaps) {
    if (!gaps || !gaps.length) return pts.length ? [pts] : [];
    const out = [];
    let cur = [];
    for (const p of pts) {
      const prev = cur[cur.length - 1];
      if (prev && gaps.some((g) => prev.t <= g.from && p.t >= g.to)) { out.push(cur); cur = []; }
      cur.push(p);
    }
    if (cur.length) out.push(cur);
    return out;
  }
  /** Count growth above a running high-water mark so rounding rebounds add no burn.
   * Gaps over two hours and reset-straddling intervals provide no usable coverage. */
  function vendorPace(rows, obs, hours, knownGaps) {
    const points = rows.filter(r => ms(r.read_at) >= obs - hours * H && ms(r.read_at) <= obs)
      .sort((a,b) => ms(a.read_at)-ms(b.read_at));
    // The newest gap that ends inside this window, counting the one just before its first reading.
    const gaps = knownGaps ?? readingGaps(rows.filter(r => ms(r.read_at) <= obs));
    const gap = gaps.filter(g => g.to >= obs - hours * H).pop();
    let used = 0, elapsed = 0, high = points[0]?.pct;
    for (let i=1; i<points.length; i++) {
      const a=points[i-1], b=points[i], from=ms(a.read_at), to=ms(b.read_at), dt=to-from, z=ms(a.reset_at);
      if (dt<=0) continue;
      if (gaps.some(g => from < g.to && to > g.from) || high-b.pct>VENDOR_ROUNDING || (Number.isFinite(z) && z>from && z<=to)) {
        high=b.pct; continue;
      }
      used += Math.max(0,b.pct-high); high=Math.max(high,b.pct); elapsed += dt;
    }
    // Just after a gap the pace is unknown until 15 min of readings exist again: `back` is when. The chart marks the gap
    // itself (one dashed band), so the cells only say when the pace returns, not the gap again.
    const back = elapsed < 15*MIN && gap && points.length && obs - gap.to < 15*MIN ? gap.to + 15*MIN : null;
    const reason = points.length < 2 && !gap ? `no readings in the last ${hours} h`
      : back ? `back at ${hm(back)}`
      : points.length < 2 ? `no readings in the last ${hours} h`
      : elapsed < 15*MIN ? (elapsed > 0 ? `only ${Math.round(elapsed/MIN)} min of readings (needs 15)`
        : "no intervals of at most 2 h without a reset") : null;
    return { per: reason ? null : used/(elapsed/H), reason, back, elapsed };
  }
  /** A vendor pace's basis: the lookback when its readings fill it, else how much of a long one they really cover. */
  function vendorCoverage(p, hours) {
    const label = lookbackLabel(hours);
    return hours >= 24 && p && p.elapsed < hours * H * 0.9 ? `${span(p.elapsed)} of readings in the last ${label}` : `observed over the last ${label}`;
  }
  const ANTIGRAVITY_POOLS = [["gemini", "Gemini models"], ["other", "Claude and GPT models"]];
  const handWindowLabel = (window) => window === "7d" ? "Weekly" : "5-hour";
  // ---------- Antigravity, read automatically from agy usage --json on the M1 (docs/agy-quota.md) ----------
  /** An automatic reading older than this gives way to the hand reading (GET /api/usage uses the same limit). */
  const AGY_FRESH = 30 * MIN;
  const AGY_FAILED = { busy: "another read was running", "no-agy": "agy is not installed", "not-ready": "agy did not open",
    "no-menu": "agy did not offer /usage", "no-panel": "agy showed no quota panel", garbled: "agy could not return quota",
    timeout: "agy did not answer in time" };
  /** One window of agy's reading: % left and its refresh time. Past its refresh time it has not been read since.
   * A window disabled by the weekly limit takes the weekly refresh. */
  function agyMeter(m, now, weekly) {
    if (m.off) {
      const reset = m.off === "weekly" ? ms(weekly && weekly.refreshes_at) : NaN;
      if (Number.isFinite(reset) && reset <= now) return { left: null, reset, refreshed: true };
      return { left: null, reset, refreshed: false, off: m.off };
    }
    const reset = ms(m.refreshes_at);
    if (Number.isFinite(reset) && reset <= now) return { left: null, reset, refreshed: true };
    return { left: m.left_pct, reset, refreshed: false };
  }
  /** A window agy reports full whose refresh is one whole window after the read: nothing has started it yet. */
  const notStarted = (m, at, length) => m.left === 100 && Number.isFinite(m.reset) && Math.abs(m.reset - at - length) <= 2 * MIN;
  /** The M4 transfer's Antigravity windows (T3 Code's own agy read), by pool and window, while that row is current. */
  function transferMeters(row, now) {
    const obs = ms(row && row.observed_at);
    if (!row || row.stale || !Array.isArray(row.windows) || !(obs <= now + MIN) || now - obs > 10 * MIN) return { obs, windows: [] };
    return { obs, windows: row.windows.filter((w) => Number.isFinite(w.pct) && w.pct >= 0 && w.pct <= 100 && (w.window === "5h" || w.window === "7d")) };
  }
  /** Both named windows of every pool, each from the newest source that has it: agy's own read while it is current,
   * else the M4 transfer's current window, else agy's last read shown with its age (a window past its refresh is
   * never shown as current), else an explicit "no reading". `lab` is null only when no source has a pool at all;
   * `why` says what happened to the automatic read (null: never ran). */
  function agyState(q, row, rng, paceHours, refreshFailed) {
    const read = ms(q && q.read_at), tried = ms(q && q.attempted_at);
    const failedAt = q && q.last_error && Number.isFinite(tried) && !(tried <= read) ? tried : NaN;
    const failWords = q && q.last_error ? AGY_FAILED[q.last_error] || "it failed" : null;
    const qPools = q && Array.isArray(q.pools) ? q.pools : [];
    const fresh = Number.isFinite(read) && read <= rng.now + MIN && rng.now - read <= AGY_FRESH && qPools.length > 0;
    const why = !q ? null : Number.isFinite(failedAt) ? `automatic read failed ${hm(failedAt)}: ${failWords}`
      : Number.isFinite(read) ? `automatic read ${span(rng.now - read)} old` : null;
    const t = transferMeters(row, rng.now);
    if (!qPools.length && !t.windows.length) return { lab: null, why };
    const pick = (poolId, p, key, window) => {
      const length = window === "7d" ? 7 * D : 5 * H;
      const own = p && Number.isFinite(read) ? agyMeter(p[key], rng.now, p.weekly) : null;
      const sent = t.windows.find((w) => w.id === poolId && w.window === window);
      const sentReset = ms(sent && sent.resets_at);
      // agy's window counts as a reading only with a number (a genuine 0 included) or an explicit off; a window it did not
      // report, or one past its refresh, leaves the slot to any current transfer window, whichever read is newer.
      const usable = own && (own.left !== null || !!own.off), current = sent && !(sentReset <= rng.now);
      let m;
      if (usable && fresh) m = { ...own, at: read };
      else if (current && (!usable || !(t.obs <= read))) m = { left: 100 - sent.pct, reset: sentReset, refreshed: false, at: t.obs, via: "T3 Code" };
      else if (own) m = fresh ? { ...own, at: read } : { ...own, at: read, old: true };
      // A transfer window past its reset: it reset, and nothing has read it since.
      else if (sent && !(t.obs <= read)) m = { left: null, reset: sentReset, refreshed: true, at: t.obs, via: "T3 Code" };
      else return { left: null, reset: NaN, refreshed: false, missing: true };
      return m.left !== null && notStarted(m, m.at, length) ? { ...m, idle: true } : m;
    };
    const pools = ANTIGRAVITY_POOLS.flatMap(([poolId, label]) => {
      const p = qPools.find((x) => x.id === poolId);
      if (!p && !t.windows.some((w) => w.id === poolId)) return [];
      const weekly = pick(poolId, p, "weekly", "7d"), five = pick(poolId, p, "five_hour", "5h");
      // The recorded weekly line, through the same model as every other lab card (it appears after 2 h of readings).
      const chart = vendorMeter("antigravity", label, { pct: weekly.left === null ? null : Math.round((100 - weekly.left) * 1000) / 1000,
        observed_at: Number.isFinite(weekly.at) ? new Date(weekly.at).toISOString() : null,
        resets_at: Number.isFinite(weekly.reset) ? new Date(weekly.reset).toISOString() : null,
        window: "7d", stale: !!weekly.old, stale_reason: weekly.old ? `last read ${span(rng.now - weekly.at)} ago` : null,
        // The line recorded from the same source as the number: agy's own weekly series, or the transfer's pool series.
        history: weekly.via ? row.pool_history && row.pool_history[poolId] : q && q.history && q.history[poolId] && q.history[poolId].weekly,
        history_coverage: weekly.via ? row.pool_history_coverage && row.pool_history_coverage[poolId]
          : q && q.history_coverage && q.history_coverage[poolId] && q.history_coverage[poolId].weekly },
        rng, paceHours, false, AGY_FRESH);
      // Only a current window counts toward what is left; an old one is shown with its age, never as current.
      const lefts = [weekly, five].filter((m) => m.left !== null && !m.old).map((m) => m.left);
      return [{ poolId, name: label, models: p && Array.isArray(p.models) ? p.models : [], weekly, five, chart,
        used: lefts.length ? 100 - Math.min(...lefts) : null }];
    });
    const binding = pools.filter(p => p.used !== null).sort((a, b) => b.used - a.used)[0];
    return { lab: { id: "antigravity", name: "Antigravity", count: 1, auto: true, read, fresh, now: rng.now, failedAt, failWords, cap: 100,
      sentAt: t.windows.length ? t.obs : NaN, refreshFailed: !!refreshFailed, used: binding ? binding.used : null, reset: NaN, stale: false, why: null, pools,
      st: { nextReset: { gain: null, value: "Unknown", sub: null }, poolEmpty: { value: "Unknown" } } }, why };
  }

  /** Why a Refresh usage readback did not put agy's new reading on the card. */
  const READBACK = {
    failed: "the card could not load that reading",
    absent: "the dashboard has no agy reading now",
    older: "the dashboard answered with an earlier agy reading",
    replaced: "a page read that started later had already updated the card",
  };
  /** The Antigravity card's Refresh usage line. `r` is {state, at, result, failure, applied, readback, shown}: `at` is
   * the click, `result` POST /api/refresh's answer, `failure` {lost} when no answer came back or {status} for an error
   * answer, `applied` whether the card took a usable reading from this refresh's own readback, `readback` why not
   * (a READBACK key), `shown` the read time of the reading on the card (null or omitted: none is displayed).
   * Only a reading the card took is called refreshed; every other line names the reading the card shows. */
  function agyRefreshWords(r) {
    if (!r) return null;
    if (r.state === "running") return { busy: true, failed: false, words: "agy can take up to 30 s to answer." };
    const x = r.result, read = ms(x && x.read_at), has = Number.isFinite(r.shown);
    const still = has ? `The card still shows the ${hm(r.shown)} read.` : "No earlier reading is displayed.";
    const fail = (words) => ({ busy: false, failed: true, words });
    if (!x) return fail(r.failure && r.failure.status
      ? `Refresh at ${hm(r.at)} could not complete on the dashboard (HTTP ${r.failure.status}). ${still}`
      : `Refresh at ${hm(r.at)}: no answer came back, so whether agy read is not known. ${still}`);
    if (x.outcome === "read" && r.applied !== true) {
      const why = READBACK[r.readback] || READBACK.failed, moved = r.readback === "older" || r.readback === "replaced";
      return fail(`agy read at ${hm(read)}, but ${why}. ${moved && has ? `The card shows the ${hm(r.shown)} read.` : still}`);
    }
    if (x.outcome === "read")
      return { busy: false, failed: false, words: `Refreshed: agy read ${hm(has ? r.shown : read)}` + (x.joined === "scheduled" ? ", by the scheduled read that was already running" : "") };
    if (x.outcome === "busy") return fail(`Refresh at ${hm(r.at)} did not run: another agy read was still running. ${still}`);
    const tried = ms(x.attempted_at);
    return fail(`Refresh at ${hm(Number.isFinite(tried) ? tried : r.at)} failed: ${AGY_FAILED[x.error] || AGY_FAILED.garbled}. ${still}`);
  }
  /** Of two agy readings, the later attempt; a response with no reading at all is kept as it is. */
  const newerAgy = (a, b) => (a && b && ms(a.attempted_at) > ms(b.attempted_at) ? a : b);
  /** The agy reading a response leaves on the card. Page reads and Refresh usage readbacks share one order (`readSeq`);
   * `at` is the number of the newest response the card has taken for this field. A response that started before it
   * keeps the card's reading, whatever it carries (an older file, or none); a later one is the server's current
   * answer, an absent file included. */
  const keepAgy = (current, incoming, started, at) => (started < at ? current : newerAgy(current, incoming));
  /** A reading with at least one pool and a read time: something the card can show as current numbers. */
  const usableAgy = (q) => !!q && Number.isFinite(ms(q.read_at)) && Array.isArray(q.pools) && q.pools.length > 0;

  function vendorLab(id, name, v, rng, paceHours = 3) {
    const auto = id === "antigravity" ? agyState(v?.agy_quota, v && !v.error ? v.vendors?.antigravity : null, rng, paceHours, v?.refresh_failed) : { lab: null, why: null };
    const reading = v?.hand_reading;
    // A hand reading newer than every automatic source still wins; otherwise the automatic card keeps both windows.
    const newest = auto.lab ? Math.max(...[auto.lab.read, auto.lab.sentAt].filter(Number.isFinite), -Infinity) : -Infinity;
    if (auto.lab && (auto.lab.fresh || !reading || !(ms(reading.read_at) > newest))) return auto.lab;
    const live = liveVendorLab(id, name, v, rng, paceHours);
    if (id !== "antigravity" || live.used !== null || !reading) return auto.why && live.stale ? { ...live, why: cap1(auto.why) } : live;
    const read = ms(reading.read_at);
    const age = rng.now - read;
    // The card says which reading it shows: the hand reading, and why not the automatic one.
    const why = `Read by hand, ${dayDate(read)} ${hm(read)}` + (age >= 7 * D ? ` · ${span(age)} ago` : "") + (auto.why ? ` · ${auto.why}` : "");
    const pools = ANTIGRAVITY_POOLS.map(([poolId, name]) => {
      const p = reading.pools[poolId];
      const windows = [
        { window: "7d", left: p.weekly_left, reset: ms(p.weekly_resets_at), limit: read + 7 * D },
        { window: "5h", left: p.five_hour_left, reset: ms(p.five_hour_resets_at), limit: read + 5 * H },
      ];
      const isExpired = ({ limit, reset }) => limit <= rng.now || reset <= rng.now;
      const current = windows.filter(w => !isExpired(w)).sort((a, b) => a.left - b.left)[0];
      if (!current) return { poolId, name, cap: 100, used: null, why: "Reset since the last hand reading" };
      return { poolId, name, cap: 100, used: 100 - current.left, window: current.window, reset: current.reset,
        expiredWindow: windows.find(w => isExpired(w) && w.left < current.left)?.window, why: null };
    });
    return { id, name, count: live.count, read, why, hand: true, used: null, pools };
  }
  /** Codex and Grok Build: when the binding window has passed its reset since the feed chose it, the tightest window
   * still current takes its place at this clock; ties go as in boundLimit and the server's bindingWindow, a missing reset
   * last. Only the binding changes: age, time and source checks still apply. */
  function rebind(id, r, now) {
    if (!r || (id !== "codex" && id !== "cursor") || !Array.isArray(r.windows) || !(ms(r.resets_at) <= now)) return r;
    const live = r.windows.filter((w) => Number.isFinite(w.pct) && w.pct >= 0 && w.pct <= 100 && !(ms(w.resets_at) <= now))
      .sort((a, b) => b.pct - a.pct || (ms(b.resets_at) || 0) - (ms(a.resets_at) || 0))[0];
    return live ? { ...r, pct: live.pct, window: live.window ?? null, kind: live.kind ?? null, resets_at: live.resets_at ?? null } : r;
  }
  function liveVendorLab(id, name, v, rng, paceHours) {
    const r = rebind(id, v && !v.error ? v.vendors?.[id] : null, rng.now);
    const refreshFailed = v?.refresh_failed;
    const windows = id === "antigravity" && Array.isArray(r?.windows) ? r.windows : [];
    if (!windows.length) {
      const lab = vendorMeter(id, name, r, rng, paceHours, refreshFailed);
      const limits = vendorLimits(lab, r, rng.now);
      return limits.every(l => l.m.state === "inferred-full")
        ? { ...lab, used: 0, inferred: true, why: "100% left · inferred from reset; awaiting a new reading" } : lab;
    }
    const pools = ANTIGRAVITY_POOLS.map(([pool, label]) => {
      const meter = windows.find(w => w.id === pool);
      return { ...vendorMeter(id, label, { ...r, ...meter, pct: meter?.pct ?? null, resets_at: meter?.resets_at ?? null,
        history: r?.pool_history?.[pool], history_coverage: r?.pool_history_coverage?.[pool] },
        rng, paceHours, refreshFailed), poolId:pool };
    });
    const binding = pools.filter(p => p.used !== null).sort((a,b) => b.used - a.used || (b.reset || 0) - (a.reset || 0))[0];
    if (binding) return { ...binding, name, pools };
    const summary = vendorMeter(id, name, r, rng, paceHours, refreshFailed);
    const latestPool = pools.find(p => windows.some(w => w.id === p.poolId)) ?? pools[0];
    return { ...latestPool, name, why: summary.stale ? summary.why : latestPool.why };
  }
  function vendorMeter(id, name, r, rng, paceHours, refreshFailed, maxAge = 10 * MIN) {
    const hasPct = Number.isFinite(r?.pct) && r.pct >= 0 && r.pct <= 100;
    const obs = ms(r?.observed_at), reset = ms(r?.resets_at);
    const issue = !r ? "the M4's numbers did not arrive"
      : r.stale ? (r.stale_reason || "Reading may be out of date")
      : !hasPct ? (r.stale_reason || "no current percentage reading")
      : !Number.isFinite(obs) ? "Reading time is unknown"
      : obs > rng.now + MIN ? "Reading time is in the future"
      : reset <= rng.now ? "Reset has passed"
      : rng.now - obs > maxAge ? `Reading is over ${maxAge / MIN} minutes old` : null;
    let why = null;
    if (issue) {
      const known = hasPct && obs <= rng.now + MIN ? obs : -Infinity;
      const last = (Array.isArray(r?.history) ? r.history : []).reduce((latest, point) => {
        const t = ms(point.read_at);
        return Number.isFinite(point.pct) && t <= rng.now ? Math.max(latest, t) : latest;
      }, known);
      const reason = issue.replace(/^no (?:usage )?reading(?: available)?/i, "quota reading unavailable");
      why = Number.isFinite(last) ? `No reading since ${dayHm(last)}; ${reason.charAt(0).toLowerCase() + reason.slice(1)}`
        : reason === "quota reading unavailable" || reason === "no current percentage reading" ? "No reading"
        : `No reading. ${reason.charAt(0).toUpperCase() + reason.slice(1)}`;
    } else if (refreshFailed) {
      why = `Last read ${hm(obs)}`;
    }
    const reading = !issue;
    const failed = r && r.history && r.history.error;
    const rows = r && Array.isArray(r.history) ? r.history.filter((h) => h.window === r.window &&
      Number.isFinite(h.pct) && h.pct >= 0 && h.pct <= 100 && ms(h.read_at) <= obs).sort((a,b)=>ms(a.read_at)-ms(b.read_at)) : [];
    const hours = new Set(rows.map((h) => h.hour)).size;
    const coverage = chartCoverage(r, rows, obs, reading);
    const rec = recorded(coverage.rows, "pct", reading ? { pct: r.pct, observed_at: r.observed_at } : null);
    const { gaps } = coverage;
    // Where readings come back, the line starts at that reading: a hold point on the exact hour, or a logged reset at that
    // moment, would otherwise draw a vertical from the value before the gap (its badge stays; only the line starts clean).
    const across = (a, b) => gaps.some((g) => a.t <= g.from && b.t >= g.to);
    if (gaps.length) rec.pts = rec.pts.filter((p, i, all) => !gaps.some((g) => (p.t > g.from && p.t < g.to) ||
      (p.t === g.to && all[i + 1] && all[i + 1].t === g.to)));
    // Without a logged reset clock, only the drop's observation time is known. A drop across a gap happened at some
    // unknown time inside it: the break in the line already shows it, so no badge and no vertical at the gap's end.
    for (let i=1; i<rec.pts.length; i++) if (!across(rec.pts[i-1], rec.pts[i]) && rec.pts[i-1].v - rec.pts[i].v > VENDOR_ROUNDING && !rec.steps.some(s=>s.t===rec.pts[i].t)) {
      rec.steps.push({t:rec.pts[i].t,gain:rec.pts[i-1].v-rec.pts[i].v,observed:true});
      rec.pts.splice(i,0,{t:rec.pts[i].t,v:rec.pts[i-1].v}); i++;
    }
    const samples = reading ? [...coverage.rows,{read_at:r.observed_at,pct:r.pct,reset_at:r.resets_at}] : coverage.rows;
    const pace = vendorPace(samples,obs,paceHours, gaps);
    const reason = issue || (failed ? "pace readings did not load" : pace.reason);
    const unknown = { value: "Unknown", sub: reason };
    // Pool and First empty hang on the pace beside them: after a gap they say only "Unknown"; Pace says when it is back.
    const afterGap = !issue && !failed && pace.back !== null;
    const per = reason ? null : pace.per;
    const per24 = !failed && reading && paceHours !== 24 ? vendorPace(samples,obs,24,gaps).per : null;
    const period = r && /^(\d+)d$/.exec(r.window || "");
    const repeat = period ? Number(period[1])*D : NaN;
    // A window of hours or minutes sent without a reset time still ends within its own length of this reading.
    const short = r && !Number.isFinite(reset) && /^(\d+)([mh])$/.exec(r.window || "");
    const ends = short ? obs + short[1]*(short[2] === "h" ? H : MIN) : Infinity;
    const start = reading ? {t:obs,v:r.pct} : null;
    const line = (rate, to) => start && rate !== null ? projection(start,rate,reset,Math.min(to,ends),repeat) : null;
    const p = line(per, rng.T1), p24 = line(per24, rng.T1), run = line(per, Math.max(rng.now+14*D, reset || 0)); // at least to the reset
    // Full at the very moment of a reset, this one or a later one, is not a run-out: the allowance is back at once.
    const atReset = (t) => { const past = Math.round(t) - reset; return past === 0 || (past > 0 && past % repeat === 0); };
    const empty = run && run.pts.find(q=>q.v>=100 && !atReset(q.t));
    const lasts = Number.isFinite(reset) ? reset>rng.now && (!empty || empty.t>reset) : !empty && ends < rng.now+14*D;
    const exhaustion = reading && r.pct >= 100 ? {value:"Empty now",sub:null} : run ? {value:lasts ? "None before reset"
      : empty ? (empty.t<=rng.now ? "Empty now" : span(empty.t-rng.now)) : "Over 14 days",
      sub:empty && repeat>0 && reset>rng.now && empty.t>reset ? `projected run-out after the next reset, at the last ${lookbackLabel(paceHours)} pace` : `at the last ${lookbackLabel(paceHours)} pace`}
      : afterGap ? { value: "Unknown", sub: null } : unknown;
    const d = drain(rec.pts, rng.T0, obs, gaps), dp = p ? drain(p.pts,obs,rng.T1) : [];
    return { id, name, count: 1, cap: 100, used: reading ? r.pct : null, window: r?.window, kind: r?.kind, read: obs,
      reset: reading ? reset : NaN, stale: !!issue, why,
      st: { poolEmpty: exhaustion, firstEmpty: exhaustion,
        burn: per === null ? unknown : {value:r1(per)+"%/h",sub:vendorCoverage(pace, paceHours)},
        nextReset: reading && Number.isFinite(reset) ? { gain: "+" + r0(r.pct) + "%", value: dayHm(reset),
          sub: reset > rng.now ? `in ${span(reset - rng.now)}${reading ? ", at today's level" : ""}` : "passed" }
          : { gain: null, value: "Unknown", sub: "no reset time" } },
      steps: [...rec.steps,...(p ? p.resets : [])], chart: { remaining: { rec: toLeft(rec.pts, 100), proj: p ? toLeft(p.pts,100) : [], proj24: p24 ? toLeft(p24.pts,100) : null },
        drain: { rec: d, proj: dp, proj24: p24 ? drain(p24.pts,obs,rng.T1) : null }, drainCap: Math.max(2, Math.ceil(Math.max(0, ...d.map((p) => p.v),...dp.map(p=>p.v)) / 2) * 2), gaps },
      compact: failed ? "No chart: the usage history did not load. It comes back with the next good refresh."
        : !reading ? `No chart: there is no ${name} reading to draw.`
        : hours < MIN_HISTORY_HOURS ? (r.history ? `No chart yet: ${hours} h of history; the chart needs ${MIN_HISTORY_HOURS} h and appears on its own then.`
          : `No chart: tokenlayer keeps no ${name} history yet, only this reading.`) : null };
  }

  // ---------- span pickers (Agents per Mac, Spend by project) ----------
  // Each picker keeps its choice in the address (?span=, and ?macs= on Agents) so a reload or a link keeps it; the plain
  // address is each view's default, which is what the page showed before the pickers. routing.js has the same rule.
  const AGENT_SPANS = { "7d": { label: "7 d", over: "last 7 days" }, "30d": { label: "30 d", over: "last 30 days" } };
  const MAC_VIEWS = { each: { label: "Each Mac" }, both: { label: "Both Macs" } };
  const SPEND_SPANS = { week: { label: "This week" }, lastweek: { label: "Last week" }, "30d": { label: "30 days" },
    "90d": { label: "90 days" }, all: { label: "All" } };
  /** Spend's two sources, first in the controls because they decide which spans exist: the daily history of every app
   * (the default), or the live hub (Claude only, exact to the minute, with request counts). The hub view reaches 30 days (session folders are kept 30 days), so it has the first three spans only. */
  const SPEND_SOURCES = { apps: { label: "Daily history" }, hub: { label: "Live hub" } };
  const HUB_SPANS = ["week", "lastweek", "30d"];
  const SPEND_BY = {
    agent: { key: "agents", caption: "by agent", totals: "agent" },
    location: { key: "locations", caption: "by where it ran", totals: "location" },
    model: { key: "models", caption: "by model", totals: "model" },
  };
  /** The span the hub source can show for a span asked for: the longer spans fall back to its longest, 30 days. */
  const hubSpan = (span) => HUB_SPANS.includes(span) ? span : "30d";
  const PAGE_SPANS = { agents: { spans: AGENT_SPANS, fallback: "7d" }, spend: { spans: SPEND_SPANS, fallback: "week" } };
  /** The value `key` names in a page address, or `fallback` when it is missing or not one of `allowed`. */
  function spanFromURL(search, allowed, fallback, key = "span") {
    let v = null;
    try { v = new URLSearchParams(search || "").get(key); } catch { v = null; }
    return v !== null && Object.prototype.hasOwnProperty.call(allowed, v) ? v : fallback;
  }
  /** The query with `key` set, or dropped at its default. */
  function spanQuery(search, key, value, fallback) {
    const q = new URLSearchParams(search || "");
    if (value === fallback) q.delete(key); else q.set(key, value);
    const out = q.toString();
    return out ? "?" + out : "";
  }
  /** Start of agents bar `i` from the span's first bar: Israel-clock bars, as the server's (a 6-hour bar is 5 or 7 hours
   * long on a clock-change day, so `start + i * step` drifts by an hour after one; the bar's middle never leaves it). */
  function agentBarStart(start, i, bucketHours) {
    if (bucketHours === 1) return start + i * H;
    const t = start + i * bucketHours * H + (bucketHours / 2) * H, p = il(t), floor = p.h - (p.h % bucketHours);
    let at = t - (((p.h - floor) * 60 + p.mi) * 60 + p.s) * 1000 - (t % 1000);
    for (let guard = 0; guard < 2 && il(at).h !== floor; guard++) at += (il(at).h === (floor + 23) % 24 ? 1 : -1) * H;
    return at;
  }
  /** The chart header's peak (D2): "Peak 35 · Sat 00:00", the busiest bar and when it started; nothing on an empty span. */
  function peakPill(mac, bucketHours) {
    let at = 0;
    mac.hours.forEach((a, i) => { if (a > mac.hours[at]) at = i; });
    if (!(mac.hours[at] > 0)) return "";
    return `<span class="peak-pill">Peak <b>${mac.hours[at]}</b> · ${esc(dayHm(agentBarStart(ms(mac.hours_start), at, bucketHours)))}</span>`;
  }
  /** What one agents bar covers, for its caption: "in that hour" / "in those 6 hours". */
  const barSpanWords = (bucketHours) => bucketHours === 1 ? "that hour" : `those ${bucketHours} hours`;
  /** The caption under an agents chart. Session data is kept `keptDays`, so the 30-day span says so: no longer span exists yet. */
  function agentsCaption(span, bucketHours, both, keptDays = 30) {
    const over = (AGENT_SPANS[span] || AGENT_SPANS["7d"]).over;
    // Where the span reaches as far back as sessions are kept, say that once instead of "30 days" twice.
    const reach = span === "30d" && keptDays === 30 ? "last 30 days, as far back as sessions are kept"
      : span === "30d" ? `${over} (sessions are kept ${keptDays} days)` : over;
    return `Each bar: conversations active ${both ? "on either Mac " : ""}in ${barSpanWords(bucketHours)}${both ? ", counted once" : ""}, ${reach}`;
  }
  /** The Spend heading: the span, its dates, and that it is Claude through the hub only (other harnesses come later). */
  function spendHeading(spanId, total, now, tokensWords) {
    const back = (["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(il(now).wd) + 7) % 7;
    // From noon, so a 23- or 25-hour day on the way back never lands on the wrong date.
    const weekStart = midnight(midnight(now) + 12 * H - back * D);
    const all = `: ${tokensWords(total)} tokens.`;
    // The scope first (the picker above already says the span), the dates only where they add something, the total last.
    if (spanId === "lastweek") {
      const lastStart = midnight(weekStart - 6 * D - 12 * H), lastEnd = weekStart - 12 * H;
      return `Claude through the hub, ${dayDate(lastStart)} to ${dayDate(lastEnd)}${all}`;
    }
    if (spanId === "30d") return `Claude through the hub, last 30 days${all}`;
    return `Claude through the hub, since ${dayDate(weekStart)}${all}`;
  }
  /** An Israel day ("YYYY-MM-DD") as the page writes dates ("Mon 30 Nov"); noon UTC is that same date in Israel. */
  const dayOf = (day) => dayDate(Date.parse(day + "T12:00:00Z"));
  /** The all-apps heading: scope and dates, then the tokens and their cost at API prices. */
  function spendAppsHeading(s, tokensWords, usdWords) {
    const dates = s.span === "week" ? `since ${dayOf(s.from)}` : s.span === "lastweek" ? `${dayOf(s.from)} to ${dayOf(s.to)}`
      : s.span === "all" ? `since ${dayOf(s.from)}` : `last ${s.span === "90d" ? 90 : 30} days`;
    const cost = s.total.cost === null ? "" : `, ${usdWords(s.total.cost)} at API prices`;
    return `Every app, ${dates}: ${tokensWords(s.total.tokens)} tokens${cost}.`;
  }
  /** Dollars as the page shows them: cents under $10, whole dollars above; no price is a dash. */
  const usd = (n) => n === null || n === undefined ? "—" : n < 10 ? "$" + n.toFixed(2) : "$" + Math.round(n).toLocaleString("en");
  /** A time-strip bar's label: the weekday on daily bars, "30 Nov" on weekly, the month on monthly. */
  function stripLabel(start, bucket) {
    const p = il(Date.parse(start + "T12:00:00Z"));
    return bucket === "day" ? p.wd : bucket === "week" ? `${p.d} ${p.mon.slice(0, 3)}` : p.mon.slice(0, 3);
  }
  /** The parts of a split ({key: tokens}) in `order` ([{key, name}]), the ones with tokens only. */
  const splitParts = (split, order) => order.map(({ key, name }) => ({ key, name,
    count: split && Object.prototype.hasOwnProperty.call(split, key) ? Number(split[key]) || 0 : 0 })).filter(p => p.count > 0);
  const spendEmpty = (spanId) => spanId === "lastweek" ? "No requests recorded last week."
    : spanId === "30d" ? "No requests recorded in the last 30 days." : "No requests recorded yet this week.";


  // ---------- Spend across every app: the strip and the project list (no DOM) ----------
  const BN = 1e6 * 1e3; // written so the source-date audit doesn't read it as an epoch
  /** Token counts as the page shows them: no decimals from 100 B (they would be noise), else two. */
  const tokenWords = (n) => n >= 100 * BN ? r0(n / BN) + " B" : n >= BN ? (n / BN).toFixed(2) + " B"
    : n >= 1e6 ? r0(n / 1e6) + " M" : n >= 1e3 ? r0(n / 1e3) + " K" : String(n);
  /** The short form for the strip's labels: 134 B, 19.3 B, 3.12 B, 640 M. */
  const shortTokens = (n) => n >= 100 * BN ? r0(n / BN) + " B" : n >= 10 * BN ? (n / BN).toFixed(1) + " B" : tokenWords(n);
  /** The strip's bar height in px. */
  const STRIP_PX = 76;
  /** Which spans draw each column as shares: on 90 days and All the volume grows ~40x, so heights would draw the early
   * months as nothing; a share of each column shows which app ran when, and the number on top keeps the volume. */
  const SHARE_SPANS = ["90d", "all"];
  /**
   * The time strip as data. Shares (90 days, All): every column with tokens is full height, split by its parts, with its
   * total on top. Tokens (the shorter spans): height is tokens against the peak column, and a column with any tokens is
   * at least a 3 px stub, never empty; the peak's total sits on top. Either way a part under 2 px folds into its column
   * (the column's biggest part always draws), and a hatched part under 4 px is drawn solid (`thin`): dashes mean "no
   * readings" on this dashboard. A bar the span only partly covers is `part`: today's is `in_progress` (drawn as the open
   * frame every chart uses for a bar still filling), one the span's or the records' start cuts is `clipped` (a dashed left
   * edge), and one can be both. A bar wholly before the records start is `pre` (the no-records band), and this week's days
   * to come are `future`; both come from the producer's coverage, never from where tokens happen to be zero.
   * `axis` is the left scale, top to bottom: tokens against the peak column, or shares when every column is full height.
   */
  function stripModel(s, order, key) {
    const mode = SHARE_SPANS.includes(s.span) ? "share" : "tokens";
    const peakTokens = Math.max(0, ...s.periods.map((p) => p.tokens));
    const peakAt = peakTokens > 0 ? s.periods.findIndex((p) => p.tokens === peakTokens) : -1;
    const cols = s.periods.map((p, i) => {
      const parts = splitParts(p[key], order);
      const scale = mode === "share" ? (p.tokens || 1) : (peakTokens || 1);
      const px = p.tokens <= 0 ? 0 : mode === "share" ? STRIP_PX : Math.max(3, STRIP_PX * p.tokens / scale);
      const big = parts.reduce((m, x) => (x.count > m.count ? x : m), { count: -1 });
      const drawn = parts.map((x) => ({ ...x, px: STRIP_PX * x.count / scale })).filter((x) => x.px >= 2 || x.key === big.key);
      const shown = drawn.reduce((n, x) => n + x.count, 0) || 1;
      for (const x of drawn) x.thin = px * x.count / shown < 4;
      const top = p.tokens <= 0 ? null : mode === "share" || i === peakAt ? shortTokens(p.tokens) : null;
      return { start: p.start, from: p.from, tokens: p.tokens, px: Math.round(px * 100) / 100, parts: drawn, top, peak: i === peakAt,
        part: !!(p.in_progress || p.clipped), in_progress: !!p.in_progress, clipped: !!p.clipped, pre: !!p.before_records, future: !!p.future,
        uncovered: p.uncovered || [] };
    });
    const axis = mode === "share" ? ["100%", "50%", "0%"] : peakTokens > 0 ? [shortTokens(peakTokens), shortTokens(peakTokens / 2), "0"] : [];
    return { mode, peakAt, cols, axis };
  }
  const stripWhen = (s, c) => s.bucket === "month" ? stripLabel(c.start, "month") : s.bucket === "week" ? "the week of " + dayOf(c.start).slice(4) : dayOf(c.start);
  /** The strip's peak, for its header (D2: the peak is said in the header, never over the bars): "Peak 118 B on Thu 4 Dec".
   * Shares draw every column full height, so there a volume peak would name a height the chart does not draw: none. */
  function stripPeak(s, model) {
    const peak = model.mode === "share" ? null : model.cols[model.peakAt];
    return peak ? { value: shortTokens(peak.tokens), when: `${s.bucket === "day" ? "on" : "in"} ${stripWhen(s, peak)}` } : null;
  }
  /** By where it ran: a place either names the app that launched it (T3 Code, Codex Desktop stamp their own names) or
   * only reports the mode the agent recorded for itself. The note names the second kind, so Terminal and Headless never
   * read as "launched from a terminal by hand": a cmuxlayer pane or a script leaves no mark, and an app can override the
   * agent's marker. Older Claude rows that cannot tell T3 from another SDK app say so. HTML (code spans); "" if none. */
  const HOW_ONLY = { terminal: "Terminal", headless: "Headless" };
  function locationNote(groups) {
    const howOnly = groups.filter((g) => g.launched_by == null && HOW_ONLY[g.key]).map((g) => HOW_ONLY[g.key]);
    const out = [];
    if (howOnly.length) {
      out.push(`${howOnly.join(" and ")} ${howOnly.length > 1 ? "are" : "is"} the mode the agent itself recorded, not what launched it, which is not recorded.`);
      if (howOnly.includes("Headless"))
        out.push("Headless includes <code>claude -p</code>, Agent SDK apps that do not name themselves, <code>codex exec</code> and the Codex SDK.");
    }
    if (groups.some((g) => g.key === "t3-or-sdk"))
      out.push("T3 or Agent SDK: older Claude rows kept no record of whether T3 or another Agent SDK app launched them.");
    return out.join(" ");
  }
  /** The words under the strip: how to read it, and which bars are part periods (still filling, or cut by the span's start). */
  function stripCaption(s, model, grouping) {
    const per = { day: "day", week: "week", month: "month" }[s.bucket];
    const when = (c) => stripWhen(s, c);
    const words = [];
    if (model.mode === "share") words.push(`Each ${per} split ${grouping}, as a share of its tokens; its total is on top.`);
    const filling = model.cols.filter((c) => c.in_progress && c.tokens > 0)
      .map((c) => `${s.bucket === "day" ? (c.start === s.to ? "today" : when(c)) : s.bucket === "month" ? when(c) : "this week"} so far`);
    // A period can be both: a month the records start inside that is still filling is named in each list.
    const clipped = model.cols.filter((c) => c.clipped && c.tokens > 0)
      .map((c) => `${s.bucket === "month" ? when(c) : c === model.cols[0] ? "the first week" : when(c)} from ${dayOf(c.from)}`);
    if (filling.length) words.push(`In progress: ${filling.join(", ")}.`);
    if (clipped.length) words.push(`Clipped start: ${clipped.join(", ")}.`);
    if (model.cols.some((c) => c.pre) && s.first_day) words.push(`No records before ${dayOf(s.first_day)}.`);
    const missing = coverageWords(s, [...new Set(model.cols.flatMap((c) => c.uncovered))]);
    if (missing) words.push(`Dotted underline: ${missing[0].toLowerCase() + missing.slice(1)}`);
    return words.join(" ");
  }
  /** Which agents a bar lacks records for, and since when: "No Claude records before Wed 15 Apr." (absent, not zero). */
  function coverageWords(s, keys) {
    const gaps = (s.coverage || []).filter((c) => keys.includes(c.key));
    return gaps.length ? gaps.map((c) => `No ${c.name} records before ${dayOf(c.first_day)}`).join("; ") + "." : "";
  }
  const monthLong = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", month: "long", year: "numeric" });
  /** A bar's calendar dates in Israel time, as its readout says them: the day with its weekday and year, a week's first and
   * last day with the year, a month's full name and year (a cut start adds "from" and its first day), and ", so far"
   * while it is still filling. */
  function periodWords(bucket, p) {
    const from = p.clipped ? p.from : p.start;
    const w = bucket === "day" ? `${dayOf(p.start)} ${p.start.slice(0, 4)}`
      : bucket === "week" ? `${dayOf(from)} to ${dayOf(p.end)} ${p.end.slice(0, 4)}`
        : monthLong.format(new Date(Date.parse(p.start + "T12:00:00Z"))) + (p.clipped ? `, from ${dayOf(p.from)}` : "");
    return w + (p.in_progress ? ", so far" : "");
  }
  /** The span's own dates (first and last day, with the year), the fixed scope of every legend and project readout. */
  const spanWords = (s) => s.from === s.to ? `${dayOf(s.from)} ${s.from.slice(0, 4)}` : `${dayOf(s.from)} ${s.from.slice(0, 4) === s.to.slice(0, 4) ? "" : s.from.slice(0, 4) + " "}to ${dayOf(s.to)} ${s.to.slice(0, 4)}`;
  /** Exact tokens and their share of the whole they sit in: "6,371,558 tokens, 1.9% of this day's tokens". */
  function shareWords(count, whole, of) {
    // 100% is said only for the whole: near it the share keeps a decimal, and closer still it says "over 99.9%".
    const share = whole > 0 && count > 0 ? 100 * count / whole : 0;
    const pct = share === 0 ? "0%" : count >= whole ? "100%" : share >= 99.95 ? "over 99.9%" : share >= 99.5 ? share.toFixed(1) + "%"
      : share >= 10 ? r0(share) + "%" : share >= 0.1 ? share.toFixed(1) + "%" : "under 0.1%";
    return `${Math.round(count).toLocaleString("en")} tokens, ${pct} of ${of}`;
  }
  /**
   * One bar's readout as data (no DOM). `k` is the index of the part read, among every part of the bar (tiny ones too, which
   * draw as nothing); null reads the whole bar, listing every part. The words carry the bar's dates, the part's exact
   * tokens and share, and any agent the bar has no records for.
   */
  function barReadout(s, model, i, k, parts) {
    const c = model.cols[i], p = s.periods[i], per = { day: "day", week: "week", month: "month" }[s.bucket];
    const when = periodWords(s.bucket, p);
    if (c.pre) return { when, n: `Before the records start (${dayOf(s.first_day)}): nothing could be recorded.` };
    if (c.future) return { when, n: "Still to come." };
    const note = coverageWords(s, c.uncovered);
    if (!p.tokens) return { when, n: "No usage recorded.", note };
    const x = k === null ? null : parts[k];
    if (!x) return { when, n: `${Math.round(p.tokens).toLocaleString("en")} tokens in all`, note,
      list: parts.map((y) => ({ key: y.key, name: y.name, v: tokenWords(y.count) })) };
    const drawn = c.parts.some((y) => y.key === x.key);
    return { when, what: x.name, key: x.key, n: shareWords(x.count, p.tokens, `this ${per}'s tokens`),
      step: `${k + 1} of ${parts.length}${drawn ? "" : ", too small to draw at this scale"}`, note };
  }
  /** By model's colours: each id takes its family's colour, a little darker for each id after the first in that family;
   * a row with no model id is drawn hollow, apart from ids with no known family. */
  function modelClasses(order) {
    const out = new Map();
    let family = null, n = 0;
    for (const o of order) {
      if (o.family !== family) { family = o.family; n = 0; }
      out.set(o.key, o.family + (n ? " m-s" + Math.min(3, n) : ""));
      n++;
    }
    return (k) => out.get(k) || "other";
  }
  /** Bucket rows: they sit at the bottom of the list, as on the hub view. */
  const SPEND_SPECIAL = { "(other)": "Other folders", "(no folder recorded)": "No folder recorded", "(no session id)": "No session id" };
  /** A project shows when it holds at least 1% of the span (at least 8 and at most 25 of them); the rest fold into one
   * row that opens them. Other folders and No folder recorded come last, above that row. */
  function foldProjects(rows, total, expanded = false) {
    const real = rows.filter((r) => !SPEND_SPECIAL[r.project]), special = rows.filter((r) => SPEND_SPECIAL[r.project]);
    const big = real.filter((r) => r.tokens >= 0.01 * total).length;
    const shown = expanded ? real : real.slice(0, Math.min(25, Math.max(8, big)));
    return { shown: [...shown, ...special], rest: real.slice(shown.length) };
  }
  /** A row is starred when 1% or more of its tokens have no list price (its cost then covers only the rest). */
  const starred = (r) => r.cost !== null && r.tokens > 0 && r.unpriced_tokens / r.tokens >= 0.01;

  // ---------- the default prediction: the usual week (hour-of-week, src/forecast/seasonal.ts) ----------
  // The server sends each meter's own line (% used, from its latest reading to its reset or its last supported hour) and
  // that meter's own measured error from the weekly check. Nothing here invents a line: no data, no dashes.
  const VIEWS = { usual: { label: "Usual week" }, pace: { label: "Recent pace" } };
  // The recent pace's lookback: how far back the readings its straight line stands on reach (?pace=, default 3 h). It is
  // not the chart's dates (the range beside it). The usual week has none: it always reads the default.
  const PACE_LOOKBACKS = { "1h": { hours: 1, label: "1 h" }, "3h": { hours: 3, label: "3 h" }, "6h": { hours: 6, label: "6 h" },
    "24h": { hours: 24, label: "24 h" }, "7d": { hours: 168, label: "7 d" } };
  const lookbackHours = (key) => (PACE_LOOKBACKS[key] || PACE_LOOKBACKS["3h"]).hours;
  /** "7 d" for a key or a number of hours; anything else as given. */
  function lookbackLabel(x) {
    if (PACE_LOOKBACKS[x]) return PACE_LOOKBACKS[x].label;
    const hit = Object.values(PACE_LOOKBACKS).find((l) => l.hours === x);
    return hit ? hit.label : typeof x === "number" ? `${x} h` : String(x);
  }
  /** How much of a long lookback a Claude pace really stands on, when that is short of it: a reset or a drop restarts the
   * line, and readings may begin inside the lookback. Null when it fills its lookback, or for the short lookbacks. */
  function paceCoverage(b) {
    if (!b || b.per_hour === null || b.per_hour === undefined || !(b.lookback_hours >= 24) || !Number.isFinite(b.span_min)) return null;
    if (b.span_min >= b.lookback_hours * 60 * 0.9) return null;
    const since = ms(b.since), got = `${span(b.span_min * MIN)} of readings`;
    if (b.cut === "reset") return `${got}, since its reset`;
    if (b.cut === "drop") return `${got}, since its level dropped`;
    if (!Number.isFinite(since)) return got;
    return `${got}, ${ms(b.data_from) === since ? "starting" : "from"} ${dayHm(since)}`;
  }
  const HORIZON_WORDS = { "6h": "6 h ahead", "24h": "24 h ahead", reset: "at the reset" };
  const count = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  /** One meter's measured error: a dated head, one row per horizon (thin samples said plainly), and a caveat. */
  function measuredRows(measured) {
    if (!measured) return { head: "Accuracy not measured yet.", rows: [], note: null };
    const failed = measured.failed_at ? `The last weekly check failed ${dayDate(ms(measured.failed_at))}` : null;
    if (!measured.scored_at) return { head: (failed ? failed + "; " : "") + "Accuracy not measured yet: " + (measured.reason || "no weekly check has run yet") + ".", rows: [], note: null };
    const rows = ["6h", "24h", "reset"].map((h) => {
      const x = measured.horizons && measured.horizons[h];
      if (!x || !x.n || x.mae === null) return { h: HORIZON_WORDS[h], miss: "not measured yet", checks: null };
      return { h: HORIZON_WORDS[h], miss: `off by ${r1(x.mae)} pts on average`,
        checks: x.thin ? `thin sample: ${count(x.n, "check")}, ${count(x.completed_cycles, "full cycle")}` : count(x.n, "check") };
    });
    const when = dayDate(ms(measured.scored_at));
    return { head: failed ? `${failed}; showing the ${when} result.` : `Checked ${when}.`, rows,
      note: measured.qualified === false ? "Approximate: this provider's readings carry no arrival time." : null };
  }
  /** The same, as one sentence (screen readers, tests). */
  function measuredWords(measured) {
    const m = measuredRows(measured);
    if (!m.rows.length) return m.head;
    return m.head + " " + m.rows.map((x) => `${x.h}: ${x.miss}` + (x.checks ? ` (${x.checks})` : "")).join(" · ") + "." + (m.note ? " " + m.note : "");
  }
  /** Several meters' lines added up from `from` (each held at its value there), up to where the first one ends. */
  function sumForecasts(fs, from, labels) {
    if (!fs.length || fs.some((f) => !f || !f.points)) return null;
    const lines = fs.map((f) => {
      const v0 = from <= f.points[0].t ? f.points[0].v : valueAt(f.points, from, "after");
      return v0 === null ? null : [{ t: from, v: v0 }, ...f.points.filter((p) => p.t > from)];
    });
    if (lines.some((l) => !l)) return null;
    const inferred = fs.map(f=>f.inferred_from).filter(Number.isFinite);
    const inference = inferred.length ? {inferred_from:Math.min(...inferred)} : {};
    const stop = fs.reduce((a, f) => (f.stop.at < a.stop.at ? f : a)).stop;
    const points = sumLines(lines).filter((p) => p.t <= stop.at).map(({ t, v }) => ({ t, v }));
    // At the pool's first reset only the accounts resetting then give their used share back.
    const gain = stop.why === "reset" ? fs.filter((f) => f.stop.why === "reset" && f.stop.at === stop.at)
      .reduce((a, f) => a + (valueAt(f.points, stop.at, "before") ?? f.points[f.points.length - 1].v), 0) : null;
    if (points.length < 2) return null;
    const cycle_end = Math.min(...fs.map((f) => f.cycle_end)); // the first account to reset ends what the sum can say
    // Rough lines add up to a rough line: the straight-line basis of each, never a usual-week one.
    if (fs.every((f) => f.method === "recent-pace")) return { ...inference, method: "recent-pace", points, cycle_end, stop: { ...stop, why: stop.why === "full" ? "first-full" : stop.why }, gain,
      lookback_hours: fs[0].lookback_hours, span_hours: Math.min(...fs.map((f) => f.span_hours)), readings: fs.reduce((a, f) => a + f.readings, 0),
      rate_per_hour: fs.reduce((a, f) => a + f.rate_per_hour, 0), anchor: fs.some((f) => f.anchor === "inferred") ? "inferred" : fs.some((f) => f.anchor === "held") ? "held" : "fresh",
      // Each account's pace covers its own window: kept apart, never presented as one shared span.
      parts: fs.map((f, i) => ({ label: labels && labels[i] ? labels[i] : `account ${i + 1}`, rate_per_hour: f.rate_per_hour, span_hours: f.span_hours, readings: f.readings })) };
    return { ...inference, points, stop, cycle_end, gain, weeks: { min: Math.min(...fs.map((f) => f.weeks.min)), max: Math.max(...fs.map((f) => f.weeks.max)) },
      history_days: Math.min(...fs.map((f) => f.history_days)) };
  }
  /** Why a meter has no usual-week line, with its last reading and the history on record when the server says them. */
  function whyWords(f) {
    if (f && f.words) return f.words; // already in words, led by an account label that keeps its own case
    if (!f || !f.reason) return "Not enough history to predict yet";
    if (f.cause === "reset-mismatch") return cap1(f.reason); // the history is there: only the cycle is wrong
    const last = f.last_at ? ms(f.last_at) : NaN;
    const parts = [cap1(f.reason)];
    if (Number.isFinite(last) && ["stale", "past-reset", "unknown-reset"].includes(f.cause)) parts.push(`last read ${dayHm(last)}`);
    if (f.hour_limits && Number.isFinite(f.hour_weeks))
      parts.push(`${count(f.hour_weeks, "usable earlier week")} at this hour`);
    else if (f.cause === "sparse-hour" || (Number.isFinite(f.hour_weeks) && f.history_days > 0))
      parts.push(`${r0(f.history_days)} days on record` + (Number.isFinite(f.hour_weeks) ? `, ${count(f.hour_weeks, "earlier week")} at this hour` : ""));
    if (f.hour_limits?.length) parts.push(f.hour_limits.join("; "));
    return parts.join("; ");
  }
  /** What a line says about `now` itself: used up, or over because its cycle has reset since; else null. The page's clock
   * can be past the line's end, whose last point then holds until the reset. A line reaches 100% exactly
   * (src/forecast/seasonal.ts takes care of rounding), so nearly used up is not used up. */
  function atNow(f, cap, now) {
    const pts = f.points, end = pts[pts.length - 1].t, reset = f.stop?.why === "reset" ? f.stop.at : f.cycle_end ?? f.reset ?? NaN;
    if (end <= now && reset <= now) return { value: "No prediction yet", sub: "No reading since its reset" };
    return valueAt(pts, Math.min(Math.max(now, pts[0].t), end), "after") >= cap
      ? { value: "Empty now", sub: reset > now ? "Resets " + dayHm(reset) : "Until the next reset" } : null;
  }
  /** The rough line's stats: where it ends, and the straight-line pace it stands on. */
  function roughStats(r, cap, now) {
    const end = r.points[r.points.length - 1];
    if (r.method === "shared-pace") {
      const full = ms(r.empty_at);
      return { outlook: Number.isFinite(full)
        ? { value: full <= now ? "Empty now" : "Runs out " + dayHm(full), sub: r.reason || "If recent demand holds" }
        : atNow(r, cap, now) || { value: `${r0(cap - end.v)}% left by ${dayHm(end.t)}`, sub: r.reason || "If recent demand holds" },
        basis: { value: `Up to ${r.lookback_hours} h of readings`, sub: "Uses the last hour when it gives a pace" } };
    }
    const full = r.stop.why === "full" ? end : null;
    const outlook = atNow(r, cap, now) ?? (full ? { value: "Runs out " + dayHm(full.t), sub: `in ${span(full.t - now)}, if the last ${r.lookback_hours} h pace holds` }
      : r.stop.why === "reset" ? { value: `${r0(cap - end.v)}% left at the reset`, sub: dayHm(r.stop.at) + `, if the last ${r.lookback_hours} h pace holds` }
      : { value: `${r0(cap - end.v)}% left by ${dayHm(end.t)}`, sub: (r.stop.why === "first-full" ? "when the first account runs out, " : "") + `if the last ${r.lookback_hours} h pace holds` });
    const hours = r.span_hours >= 1 ? `${r0(r.span_hours)} h` : `${r0(r.span_hours * 60)} min`;
    if (r.parts) return { outlook, basis: { value: `${r1(r.rate_per_hour)}%/h together`,
      sub: r.parts.map((p) => `${p.label}: ${r1(p.rate_per_hour)}%/h over ${p.span_hours >= 1 ? r1(p.span_hours) + " h" : r0(p.span_hours * 60) + " min"} (${count(p.readings, "reading")})`).join("; ") +
        "; straight lines, blind to the time of day" } };
    return { outlook, basis: { value: `${r1(r.rate_per_hour)}%/h over ${hours}`, sub: `${count(r.readings, "reading")}${r.anchor === "inferred" ? ", prior measured pace; full start inferred from reset" : ""}${r.anchor === "held" ? ", unchanged since the last" : ""}; a straight line, blind to the time of day` } };
  }
  /** The usual-week stats: where the line ends (or when it runs out), and what it was learned from. A meter the usual
   * week cannot predict shows its rough line's stats instead, marked rough; with neither, why and what it needs next. */
  function usualStats(f, cap, now) {
    if ((!f || !f.points) && f && f.rough && f.rough.points) return { ...roughStats(f.rough, cap, now), rough: true, why: whyWords(f), need: f.next || null };
    if (f?.rough?.method === "shared-pace" && f.rough.empty_at && ms(f.rough.empty_at) <= now)
      return { outlook: { value: "Empty now", sub: "No eligible account has quota left" }, basis: null };
    if (!f || !f.points) return { outlook: { value: "No prediction yet", sub: f && f.reason ? whyWords(f) : "not enough history to predict yet" }, basis: null,
      need: f && f.next ? f.next : null, roughWhy: f && f.rough && !f.rough.points && f.rough.reason ? f.rough.reason : null };
    const full = f.points.find((p) => p.t > now && p.v >= cap), end = f.points[f.points.length - 1];
    const outlook = atNow(f, cap, now) ?? (full ? { value: "Runs out " + dayHm(full.t), sub: `in ${span(full.t - now)}, in a usual week` }
      : f.stop.why === "reset" ? { value: `${r0(cap - end.v)}% left at the reset`, sub: dayHm(f.stop.at) + ", in a usual week" }
      : { value: `${r0(cap - end.v)}% left by ${dayHm(end.t)}`, sub: f.stop.why === "support" ? `not enough history past ${dayHm(end.t)}` : "as far as it predicts" });
    const weeks = f.weeks.min === f.weeks.max ? count(f.weeks.min, "earlier week") : `${f.weeks.min} to ${f.weeks.max} earlier weeks`;
    return { outlook, basis: { value: weeks, sub: `same hour of the week, ${r0(f.history_days)} days of readings${f.inferred_from ? "; full start inferred from reset" : ""}` } };
  }
  /** A limit's usual-week summary beside the card's main one: its own line, basis and error; why it has none; or off. */
  function meterForecast(name, f, cap, now, state) {
    if (state && state.off) return { name, off: true, value: "Off", sub: state.off };
    if (state && state.untracked) return { name, value: "Not tracked", sub: state.untracked };
    if (state && state.missing) return { name, value: "No prediction", sub: state.missing };
    const st = usualStats(f, cap, now);
    // A rough line is not the scored one: it carries no measured error.
    return { name, value: st.outlook.value, sub: st.outlook.sub, basis: st.basis, rough: !!st.rough, why: st.why || null, need: st.need || null, roughWhy: st.roughWhy || null,
      rows: !st.rough && f && f.measured ? measuredRows(f.measured) : null };
  }
  /** The part of a line up to `T1`, ending exactly there (interpolated) when the line runs on past it. */
  function clipTo(points, T1) {
    const out = points.filter((p) => p.t <= T1), next = points.find((p) => p.t > T1), prev = out[out.length - 1];
    if (next && prev && prev.t < T1) out.push({ t: T1, v: prev.v + (next.v - prev.v) * (T1 - prev.t) / (next.t - prev.t) });
    return out;
  }
  /** The part of a line from `T0` on, starting exactly there: the page's clock can be a moment after the forecast's. Both
   * points of a reset stay. */
  function clipFrom(points, T0) {
    const out = points.filter((p) => p.t >= T0), v = out.length && out[0].t > T0 ? valueAt(points, T0) : null;
    return v === null ? out : [{ t: T0, v }, ...out];
  }
  /** A lab model with its dashed line, drain and coming reset step taken from the usual-week line `f` instead of the pace. */
  function usualLab(lab, f, rng, measured, meter) {
    const cap = lab.cap || 100;
    // The drawn line: the usual week's, else (marked rough) the recent-pace estimate served beside it, else none.
    const g = f && f.points ? f : f && f.rough && f.rough.points ? f.rough : null;
    const rough = !!g && g !== f;
    const used = g ? clipTo(clipFrom(g.points, rng.now), rng.T1) : [];
    const m = rough || measured === null ? null : measured !== undefined ? measured : f && f.measured;
    // Reset stats use the forecast, independent of the visible chart window.
    // For a pool only the shares resetting first return, not the entire pool level.
    const first = lab.models?.map(({acct})=>({at:ms(acct.weekly.reset_at),label:acct.label}))
      .filter(x=>x.at > rng.now).sort((a,b)=>a.at-b.at)[0];
    const resetAt = g?.reset ?? (first ? first.at : lab.resetAt);
    let st = lab.st;
    if (resetAt > rng.now) {
      const gain = g?.method === "shared-pace" ? g.gain : lab.models ? (g?.stop.why === 'reset' && g.stop.at === resetAt ? g.gain ?? null : null)
        : lab.used >= 100 ? 100 : g ? valueAt(g.points, resetAt, 'before') ??
          (g.stop.why === 'full' && g.stop.at <= resetAt ? cap : null) : null;
      st = {...st, nextReset:{...st.nextReset, value:dayHm(resetAt), gain:gain === null ? null : '+'+r0(gain)+'%',
        sub:(first ? first.label+', ' : '')+`in ${span(resetAt-rng.now)}`+(gain === null ? '; gain unknown' : rough ? '; derived from rough estimate' : '; derived from usual week')}};
    }
    const usual = { f, line: g, rough, meter: meter || null, stats: usualStats(f, cap, rng.now), words: m === null ? null : measuredWords(m), rows: m === null ? null : measuredRows(m) };
    if (!lab.chart) return { ...lab, st, usual };
    const dProj = used.length ? drain(used, used[0].t, rng.T1) : [];
    const end = used[used.length - 1];
    return { ...lab, st, usual,
      compact: g?.method === "shared-pace" && used.length > 1 ? null : lab.compact,
      steps: [...(lab.steps || []).filter((s) => s.t <= rng.now), ...(g && g.stop?.why === "reset" && end && end.t === g.stop.at ? [{ t: end.t, gain: g.gain ?? end.v }] : [])],
      chart: { ...lab.chart, remaining: { ...lab.chart.remaining, proj: toLeft(used, cap), proj24: null },
        drain: { ...lab.chart.drain, proj: dProj, proj24: null },
        drainCap: Math.max(2, Math.ceil(Math.max(0, ...lab.chart.drain.rec.map((p) => p.v), ...dProj.map((p) => p.v)) / 2) * 2) } };
  }
  /** One Claude account as its own lab: its weekly line, its pace stats, and its usual-week line. */
  function accountLab(model, rng, pool) {
    const { acct, burn } = model, w = model.lines.find((l) => l.key === "weekly");
    const b = burn && burn.weekly, now = rng.now;
    const route = pool && pool.fillFirst ? pool.routes?.[acct.credential] : null;
    const routed = pool && pool.fillFirst;
    const reason = pool && pool.demand === null ? 'Pool demand unknown' : 'derived from fill-first routing, hub order';
    const empty = route && route.pts.find(p=>p.v>=100 && p.t>=now);
    const rw = routed ? empty ? {value:empty.t <= now ? 'Empty now' : span(empty.t-now),sub:reason,at:empty.t}
      : {value:route ? 'Not by '+dayDate(rng.T1) : 'Unknown',sub:reason} : runway(acct.weekly, b, now);
    const reset = ms(acct.weekly.reset_at);
    const start = w?.proj?.pts[0] ?? (w && acct.weekly.state !== 'inferred-full' && acct.weekly.pct !== null
      && Number.isFinite(ms(acct.weekly.observed_at)) ? {t:ms(acct.weekly.observed_at),v:acct.weekly.pct} : null);
    const resetProj = projection(start, b?.per_hour, reset, Math.max(rng.T1, reset));
    const ownGain = acct.weekly.pct >= 100 ? 100 : resetProj ? valueAt(resetProj.pts, reset, 'before') : null;
    const nextReset = Number.isFinite(reset) && reset > now ? { gain: ownGain === null ? null : '+'+r0(ownGain)+'%',
      value: dayHm(reset), sub: `in ${span(reset - now)}`+(!routed && ownGain === null ? "; gain unknown" : "") } : { gain: null, value: "Unknown", sub: "no reset time reported" };
    const burnStat = b && b.per_hour !== null && b.per_hour !== undefined ? { value: r1(b.per_hour) + "%/h", sub: paceCoverage(b) || "this account" }
      : { value: "Unknown", sub: paceWhy(acct, b) };
    if (routed) {
      burnStat.sub += '; Pool demand: '+(pool.demand === null ? 'unknown' : r1(pool.demand)+'%/h')+'; '+reason;
      const gain = Number.isFinite(reset) && reset > now ? acct.weekly.pct >= 100 ? 100
        : valueAt(pool.resetRoutes?.[acct.credential]?.pts,reset,'before') : null;
      nextReset.gain = gain === null ? null : '+'+r0(gain)+'%';
      nextReset.sub += '; '+reason+(gain === null ? '; gain unknown' : '');
    }
    const st = { poolEmpty: { value: rw.value, sub: rw.sub }, firstEmpty: { value: rw.value, sub: rw.sub }, nextReset, burn: burnStat };
    const hours = w ? new Set(w.rec.pts.map((p) => Math.floor(p.t / H))).size : 0;
    const gaps = acct.weekly_gaps || [];
    const base = { id: "claude", name: acct.label, count: 1, cap: 100, resetAt: reset, used: acct.weekly.pct, read: ms(acct.read_at), stale: acct.weekly.state === "stale",
      st, runwayStat: rw, note:routed ? reason : null, compact: !w || (hours < MIN_HISTORY_HOURS && !gaps.length) ? `No chart yet: ${hours} h of history for ${acct.label}.` : null,
      steps: w ? [...w.rec.steps, ...(routed ? route?.resets || [] : w.proj ? w.proj.resets : [])] : [] };
    if (!w) return base;
    const recUsed = w.rec.pts, projUsed = routed ? route?.pts || [] : w.proj ? w.proj.pts : [];
    const p24 = routed ? pool.routes24?.[acct.credential]?.pts : w.proj24?.pts;
    const dRec = drain(recUsed, rng.T0, w.last ? w.last.t : now, gaps), dProj = projUsed.length ? drain(projUsed, projUsed[0].t, rng.T1) : [];
    const held = heldRun(w.meter, now, rng.T1);
    return { ...base, chart: { gaps, remaining: { rec: toLeft(recUsed, 100), inferred:w.rec.inferred ? toLeft(w.rec.inferred,100) : null, proj: toLeft(projUsed, 100), proj24: p24 ? toLeft(p24, 100) : null,
      held: held ? toLeft(held, 100) : null },
      drain: { rec: dRec, proj: dProj, proj24: p24 ? drain(p24, p24[0].t, rng.T1) : null,
        held: held ? held.map(({ t }) => ({ t, v: 0 })) : null },
      drainCap: Math.max(2, Math.ceil(Math.max(0, ...dRec.map((p) => p.v), ...dProj.map((p) => p.v)) / 2) * 2) } };
  }
  /** Sort keys for a card or an account: share left (0..1), next reset, runway; unknown sorts last. */
  function sortKeys(lab, now) {
    const cap = lab.cap || 100, left = lab.used === null || lab.used === undefined ? Infinity : (cap - lab.used) / cap;
    const resets = [lab.reset, ...(lab.pools || []).map((p) => p.weekly ? p.weekly.reset : p.reset),
      ...(lab.models || []).map((m) => ms(m.acct.weekly.reset_at))].filter((t) => Number.isFinite(t) && t > now);
    const runways = (lab.models || []).map((m) => runway(m.acct.weekly, m.burn && m.burn.weekly, now).at).filter(Number.isFinite);
    return { left, reset: resets.length ? Math.min(...resets) : Infinity, runway: runways.length ? Math.min(...runways) : Infinity };
  }

  root.TL = { il, hm, dayHm, dayDate, fullDay, midnight, span, esc, recorded, projection, valueAt, sumLines,
    AGENT_SPANS, SPEND_SPANS, SPEND_SOURCES, SPEND_BY, HUB_SPANS, hubSpan, MAC_VIEWS, spanFromURL, spanQuery, agentsCaption,
    agentBarStart, spendHeading, spendEmpty, spendAppsHeading, usd, stripLabel, splitParts, dayOf, tokenWords, shortTokens,
    stripModel, stripCaption, stripPeak, peakPill, foldProjects, starred, SPEND_SPECIAL,
    coverageWords, periodWords, spanWords, shareWords, barReadout, modelClasses,
    dispatchPool, accountModel, poolHeadline, fablePool, poolModel, poolStats, vendorsFromTools, windowWords, limitName, vendorLimits, boundLimit, chartLegend, forecastFor, allowanceRows, allowancesHtml, drain, runway, heldWords, heldRun, heldTip, tipText, timedJSON,
    readingGaps, gapWords, segments, vendorPace,
    locationNote,
    refreshWords, agyRefreshWords, newerAgy, keepAgy, usableAgy, claudeLab, vendorLab, MIN_HISTORY_HOURS, markSvg, MARKS,
    VIEWS, PACE_LOOKBACKS, lookbackHours, lookbackLabel, paceCoverage, vendorCoverage, measuredWords, measuredRows, meterForecast, sumForecasts, usualStats, usualLab, accountLab, sortKeys, whyWords, roughStats };

  const PAGE = typeof document !== "undefined" && document.body ? document.body.dataset.page : null;
  if (!["usage", "agents", "spend"].includes(PAGE) || !document.getElementById) return;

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
    refresh: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M13.5 8A5.5 5.5 0 1 1 11.8 4"/><path d="M12.5 1.8v2.6H9.9"/></svg>',
  };
  const LABS = [["claude", "Claude", "--claude"], ...VENDOR_IDS];
  // The pace window of the numbers on screen.
  const ui = { data: null, vendors: null, mode: "remaining", window: "3h", lab: "all", offset: 0, charts: [],
    collapsed: {}, openGapCharts: new Set(), openAllowances: false, search: "", sort: "default", failure: null, lastOk: NaN,
    // Claude's card: "pool" (every account added up, the default) or one account's credential key, never its label.
    claudeView: "pool",
    // The order number of the newest response the Antigravity reading came from (see keepAgy).
    agyAt: 0,
    // Refresh usage, per provider: {state: "running" | "done", at, result}. Survives every re-render.
    refresh: {} };
  // Agents per Mac and Spend by project: the span asked for (from the address); the numbers on screen carry their own.
  const pageSpan = PAGE_SPANS[PAGE] || null;
  const address = () => root.location || { search: "", pathname: "/", hash: "" };
  ui.span = pageSpan ? spanFromURL(address().search, pageSpan.spans, pageSpan.fallback) : null;
  // Usage limits: which prediction the cards draw (?forecast=pace for the recent pace; the usual week is the default).
  ui.view = PAGE === "usage" ? spanFromURL(address().search, VIEWS, "usual", "forecast") : "usual";
  // The lookback asked for (kept while the usual week is shown, for the way back); `ui.window` is the one on screen.
  ui.lookback = PAGE === "usage" ? spanFromURL(address().search, PACE_LOOKBACKS, "3h", "pace") : "3h";
  // The lookback to come back to from the usual week: the last one shown, never one that failed to load.
  ui.keptLookback = ui.lookback;
  ui.macs = PAGE === "agents" ? spanFromURL(address().search, MAC_VIEWS, "each", "macs") : "each";
  // Spend: which source (?source=, default daily history) and how its bars split (?by=, default by agent; the hub view always
  // splits by model). A hub address asking for a span the hub cannot reach shows its longest, 30 days.
  ui.source = PAGE === "spend" ? spanFromURL(address().search, SPEND_SOURCES, "apps", "source") : "apps";
  ui.by = PAGE === "spend" ? spanFromURL(address().search, SPEND_BY, "agent", "by") : "agent";
  if (PAGE === "spend" && ui.source === "hub") ui.span = hubSpan(ui.span);
  ui.spendExpanded = false;
  const buttons = (id) => [...document.querySelectorAll(`#${id} button`)];
  const press = (id, value, field = "value") => {
    for (const x of buttons(id)) x.setAttribute("aria-pressed", String(x.dataset[field] === value));
  };
  function syncPageControls() {
    press(PAGE + "-span", ui.span);
    if (PAGE === "agents") press("agents-macs", ui.macs);
    if (PAGE === "spend") {
      press("spend-source", ui.source);
      press("spend-by", ui.by);
      // The hub view has request counts and is exact to the minute, but reaches 30 days only.
      for (const x of buttons("spend-span")) {
        const off = ui.source === "hub" && !HUB_SPANS.includes(x.dataset.value);
        x.disabled = off;
        if (off) x.title = "The live hub reaches back 30 days. Daily history reaches back to the first recorded day.";
        else x.removeAttribute("title");
      }
      const by = $("spend-by");
      if (by) by.hidden = ui.source === "hub";
      // The greyed spans say why in a line of their own, readable on a phone and from the keyboard (not only on hover).
      const help = $("spend-span-help");
      if (help) help.hidden = ui.source !== "hub";
    }
  }
  const keepInAddress = (key, value, fallback) => {
    const a = address();
    if (root.history) root.history.replaceState(null, "", a.pathname + spanQuery(a.search, key, value, fallback) + a.hash);
  };
  const wlabel = () => lookbackLabel(ui.window);
  const paceWords = () => `at the last ${wlabel()} pace`;
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

  function range(now) {
    const T0 = midnight(now - 8 * D + H) + ui.offset * D;
    return { now, T0, T1: midnight(T0 + 15 * D + 2 * H) };
  }

  function chartLabels(group, left, right, bottom) {
    const occupied = [];
    const bounds = (label) => {
      const {x, y, width, height} = label.getBBox();
      return {left:x, top:y, right:x + width, bottom:y + height};
    };
    return {
      reserve(label) { occupied.push(bounds(label)); },
      place(label, x, y, withinLeft = left, withinRight = right) {
        label.setAttribute("x", x); label.setAttribute("y", y);
        const b = bounds(label);
        if (b.left < withinLeft || b.right > withinRight || b.top < 0 || b.bottom > bottom ||
            occupied.some(a => b.left < a.right + 5 && b.right > a.left - 5 &&
              b.top < a.bottom + 2 && b.bottom > a.top - 2)) return false;
        this.reserve(label);
        return true;
      },
      text(value) {
        const label = svgEl("text", { "text-anchor": "middle" }, group);
        label.textContent = value;
        return label;
      }
    };
  }

  function rememberGapDisclosure(details) {
    const id = details.dataset.chartId;
    if (details.open) ui.openGapCharts.add(id);
    else ui.openGapCharts.delete(id);
  }

  const idleLabel = "No traffic through the hub";
  const gapDescription = g => g.idle ? `${idleLabel} · ${fullDay(g.from)} to ${fullDay(g.to)}` : (g.label || "No readings") + " " + exactGapWords(g);
  function chartGapDetails(wrap, id, gaps) {
    let details = wrap.querySelector(".chart-gaps");
    if (!gaps.length) {
      if (details) { rememberGapDisclosure(details); details.remove(); }
      return;
    }
    if (!details) {
      details = document.createElement("details");
      details.className = "chart-gaps";
      details.dataset.chartId = id;
      details.open = ui.openGapCharts.has(id);
      details.innerHTML = "<summary></summary><ul></ul>";
      details.querySelector("summary").dataset.focus = "gaps:" + id;
      wrap.appendChild(details);
    }
    details.querySelector("summary").textContent = `Gaps (${gaps.length})`;
    details.querySelector("ul").replaceChildren(...gaps.map(gap => {
      const item = document.createElement("li");
      item.textContent = gap.idle === undefined && !gap.label ? exactGapWords(gap) : gapDescription(gap);
      return item;
    }));
  }

  // ---------- the lab card's chart ----------
  function drawChart(wrap, cfg) {
    const svg = wrap.querySelector("svg.chart"), tip = wrap.querySelector(".tip");
    const visibleGaps = (cfg.gaps || []).filter(g => g.to > cfg.T0 && g.from < cfg.T1);
    svg.classList.toggle("has-gaps", visibleGaps.length > 0);
    const W = svg.clientWidth, Hh = svg.clientHeight;
    if (!W) return;
    const drainMode = ui.mode === "drain";
    const series = drainMode ? cfg.drain : cfg.remaining;
    const cap = drainMode ? cfg.drainCap : cfg.cap;
    const m = { l: 50, r: 16, t: visibleGaps.length ? 66 : 30, b: 30 };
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
    const showNow = cfg.now >= cfg.T0 && cfg.now <= cfg.T1;
    const bands = visibleGaps.map(g => {
      const gx = x(Math.max(g.from, cfg.T0)), gw = x(Math.min(g.to, cfg.T1)) - gx;
      svgEl("rect", { class: g.idle ? "hub-idle" : "no-records", x: gx, y: m.t, width: Math.max(1, gw), height: y(0) - m.t, rx: 3 }, plot);
      return {g, gx, gw};
    });
    chartGapDetails(wrap, cfg.id, visibleGaps);
    // A gap in the readings breaks the line and its fill (segments); the projection never crosses one.
    const path = (pts) => pts.map((p, i) => (i ? "L" : "M") + x(p.t).toFixed(1) + " " + y(p.v).toFixed(1)).join("");
    const inference = series.inferred;
    const recSegments = segments(inference ? series.rec.filter(p=>p.t <= inference[0].t) : series.rec, cfg.gaps), projSegments = segments(series.proj, cfg.gaps);
    const line = (parts) => parts.map(path).join("");
    const area = (parts) => parts.map((seg) => path(seg) + `L${x(seg[seg.length - 1].t).toFixed(1)} ${y(0)}L${x(seg[0].t).toFixed(1)} ${y(0)}Z`).join("");
    // The rough estimate is dotted and unfilled: it must not read as the usual week's line.
    if (projSegments.length && !cfg.rough) svgEl("path", { d: area(projSegments), fill: `url(#gp-${cfg.id})` }, plot);
    if (recSegments.length) svgEl("path", { d: area(recSegments), fill: `url(#g-${cfg.id})` }, plot);
    if (recSegments.length) svgEl("path", { d: line(recSegments), fill: "none", stroke: color, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }, plot);
    // Held: the level the hub proved unchanged since the last reading (in Drain, its proven 0 %/h), carried to Now. A quieter solid line with no fill,
    // so it reads as continuity, never as a reading or a prediction; the real reading keeps its dot at its own time.
    if (inference && inference.length > 1) svgEl("path", {class:"inferred-run",d:path(inference),fill:"none",stroke:color,
      "stroke-width":2,"stroke-dasharray":"2 4","stroke-linejoin":"round"},plot);
    const held = series.held;
    if (held && held.length > 1) svgEl("path", { class: "held-run", d: path(held), fill: "none", stroke: color, "stroke-width": 2, "stroke-opacity": 0.45,
      "stroke-linecap": "round" }, plot);
    if (projSegments.length) svgEl("path", { d: line(projSegments), fill: "none", stroke: color, "stroke-width": 2, "stroke-dasharray": cfg.rough ? "0.5 4.5" : "5 5",
      "stroke-linejoin": "round", "stroke-linecap": cfg.rough ? "round" : "butt" }, plot);
    // An observation shared by two gaps has a segment of its own. A move-only path cannot show that reading.
    if (!drainMode) for (const [i, part] of recSegments.entries()) {
      if (part.length === 1 && i < recSegments.length - 1)
        svgEl("circle", { cx: x(part[0].t), cy: y(part[0].v), r: 2, fill: color }, plot);
    }

    const labelGroup = svgEl("g", {}, svg);
    const labels = chartLabels(labelGroup, m.l, W - m.r, y(0));
    if (showNow) {
      const nowY = visibleGaps.length ? m.t - 7 : m.t - 15;
      svgEl("line", { x1: x(cfg.now), x2: x(cfg.now), y1: nowY + 5, y2: y(0), stroke: "rgba(255,255,255,0.24)", "stroke-width": 1, "shape-rendering": "crispEdges" }, svg);
      const label = labels.text("Now");
      label.setAttribute("x", x(cfg.now)); label.setAttribute("y", nowY);
      labels.reserve(label);
    }
    // Reserve all labels that fit inside their bands before placing any outside.
    const overflow = [];
    for (const {g, gx, gw} of bands) {
      // Keep isolated idle hours in the plot, tooltip and disclosure without stacking repeated labels.
      if (g.idle && g.to - g.from < 2 * H) continue;
      const label = labels.text(g.label || (g.idle ? idleLabel : "No readings " + gapWords(g, cfg.now)));
      label.setAttribute("class", "band-label");
      const cx = gx + gw / 2;
      if (!labels.place(label, cx, m.t + 15, gx + 5, gx + gw - 5)) overflow.push({label, cx, g});
    }
    for (const {label, cx, g} of overflow) {
      const place = () => {
        const half = label.getComputedTextLength() / 2 + 2;
        const anchor = Math.max(m.l + half, Math.min(W - m.r - half, cx));
        return [m.t - 7, m.t - 26, m.t - 45].some(row => labels.place(label, anchor, row));
      };
      if (place()) continue;
      label.textContent = g.label || (g.idle ? "Hub idle" : "No readings");
      if (!place()) label.remove();
    }
    // Every account reset is a step, labelled with what it gives back.
    if (!drainMode) {
      for (const st of cfg.steps) {
        const px = x(st.t);
        if (px < m.l || px > W - m.r - 20 || st.gain < 0.5) continue;
        const label = labels.text("+" + r0(st.gain) + "%");
        label.setAttribute("text-anchor", "start");
        let row = m.t - 7;
        while (row < y(0) && !labels.place(label, px + 5, row)) row += 16;
        if (row >= y(0)) { label.remove(); continue; }
        if (st.observed) svgEl("title", {}, label).textContent = "Observed usage drop; exact reset time unknown";
      }
    }
    // The held run is named on the chart where it has room, and ends in a hollow ring: a carried level, not a reading.
    if (held && held.length > 1) {
      const x0 = x(Math.max(held[0].t, cfg.T0)), x1 = x(held[held.length - 1].t), hy = y(held[0].v);
      const label = labels.text("Held");
      label.setAttribute("class", "held-label");
      if (!labels.place(label, (x0 + x1) / 2, hy - 8, x0 + 6, x1 - 8)) label.remove();
      svgEl("circle", { class: "held-end", cx: x1, cy: hy, r: 3.5, fill: surface, stroke: color, "stroke-width": 1.5 }, svg);
    }
    if (inference && inference.length > 1) {
      const end=inference.at(-1);
      svgEl("circle",{class:"inferred-end",cx:x(end.t),cy:y(end.v),r:3.5,fill:surface,stroke:color,"stroke-width":1.5},svg);
    }
    const last = inference ? null : series.rec[series.rec.length - 1];
    if (last && last.t >= cfg.T0 && last.t <= cfg.T1)
      svgEl("circle", { cx: x(last.t), cy: y(last.v), r: 4, fill: color, stroke: surface, "stroke-width": 2 }, svg);
    if (cfg.note) {
      svgEl("text", { x: (m.l + W - m.r) / 2, y: y(cap * 0.72) + 4, "text-anchor": "middle", class: "note" }, svg).textContent = cfg.note;
    }

    // hover: a point on the line and one line of text, as the reference ("Thu 3:00 AM · 582% left · projected")
    const cross = svgEl("line", { y1: m.t - 4, y2: y(0), stroke: "rgba(255,255,255,0.3)", "stroke-width": 1, opacity: 0, "shape-rendering": "crispEdges" }, svg);
    const pin = svgEl("circle", { r: 4, fill: color, stroke: surface, "stroke-width": 2, opacity: 0 }, svg);
    const hit = svgEl("rect", { x: m.l, y: 0, width: Math.max(0, W - m.l - m.r), height: Hh - m.b, fill: "transparent" }, svg);
    const clearTip = () => {
      tip.classList.remove("on");
      if (tip.classList.contains("gap-tip")) tip.textContent = "";
      cross.setAttribute("opacity", 0); pin.setAttribute("opacity", 0);
    };
    const summary = wrap.querySelector(".chart-gaps summary");
    if (summary) summary.onclick = clearTip;
    const showGap = (gap, px) => {
      tip.classList.add("gap-tip", "on");
      tip.textContent = gapDescription(gap);
      cross.setAttribute("x1", px); cross.setAttribute("x2", px);
      cross.setAttribute("opacity", 1); pin.setAttribute("opacity", 0);
      const width = tip.offsetWidth;
      tip.style.left = Math.max(0, Math.min(W - width, px + 12 + width > W ? px - 12 - width : px + 12)) + "px";
      tip.style.top = m.t + "px";
    };
    const position = (e) => {
      const r = svg.getBoundingClientRect(), px = (e.clientX - r.left) * W / r.width;
      const t = cfg.T0 + ((px - m.l) / (W - m.l - m.r)) * (cfg.T1 - cfg.T0);
      return {px, t, gap: visibleGaps.find(g => t > g.from && t < g.to)};
    };
    hit.addEventListener("pointermove", (e) => {
      if (e.pointerType === "touch") return;
      const {px, t, gap} = position(e);
      const past = series.rec.length && t <= series.rec[series.rec.length - 1].t;
      if (gap) { showGap(gap, px); return; }
      const onHeld = !past && held && held.length > 1 && t >= held[0].t && t <= held[held.length - 1].t;
      const onInferred = inference && t >= inference[0].t && t <= inference.at(-1).t;
      const v = onInferred ? valueAt(inference,t,"after") : past ? valueAt(series.rec, t, "after") : onHeld ? held[0].v : valueAt(series.proj, t, "after");
      if (v === null) { clearTip(); return; }
      tip.classList.remove("gap-tip");
      const alt = drainMode ? cfg.drain.proj24 : cfg.remaining.proj24;
      tip.textContent = onInferred ? `${dayHm(t)} · ${r1(v)}% left · inferred from reset` : onHeld ? heldTip(t, v, held[0].t, drainMode)
        : tipText(t, v, past, drainMode, !past && alt && alt.length ? valueAt(alt, t, "after") : null, cfg.predicted, cfg.second);
      cross.setAttribute("x1", px); cross.setAttribute("x2", px); cross.setAttribute("opacity", 1);
      pin.setAttribute("cx", px); pin.setAttribute("cy", y(v)); pin.setAttribute("opacity", 1);
      const left = px + 12 + tip.offsetWidth > W ? px - 12 - tip.offsetWidth : px + 12;
      tip.style.left = left + "px";
      tip.style.top = Math.max(0, y(v) - 30) + "px";
      tip.classList.add("on");
    });
    hit.addEventListener("pointerleave", (e) => { if (e.pointerType !== "touch") clearTip(); });
    hit.addEventListener("click", (e) => {
      if (e.pointerType !== "touch") return;
      const {px, gap} = position(e);
      if (gap) showGap(gap, px);
      else clearTip();
    });
  }

  // ---------- render: one card per provider ----------
  // Every provider has the same card: its head (name, freshness, collapse), one tile per limit it actually has, the
  // prediction's stats, then its chart. Claude adds an in-place switch between the pooled total and each account.
  /** Recent pace keeps the card's own projection and stats; only the usual-week view swaps in the usual-week line. */
  const shownLab = (lab, f, rng, measured, meter) => ui.view === "usual" ? usualLab(lab, f, rng, measured, meter) : lab;
  /** A measured error as a dated head and one line per horizon (it reads as three rows on a phone). */
  const accuracyHtml = (m) => !m ? "" : `<div class="accuracy"><p>${esc(m.head)}</p>` +
    (m.rows.length ? `<ul>${m.rows.map((x) => `<li><b>${esc(x.h)}:</b> ${esc(x.miss)}${x.checks ? ` <span class="n">(${esc(x.checks)})</span>` : ""}</li>`).join("")}</ul>` : "") +
    (m.note ? `<p>${esc(m.note)}</p>` : "") + `</div>`;
  /** Why the usual week is not drawn and what would bring it back; a rough line says it is unscored. Nothing when it is drawn. */
  const fallbackHtml = (u) => !u || (!u.rough && !u.need && !u.roughWhy) ? "" : `<p class="fc-why${u.rough ? " rough" : ""}">` +
    (u.roughWhy ? `No rough estimate either: ${esc(u.roughWhy)}. ` : "") +
    (u.rough ? `No usual-week line: ${esc(u.why.replace(/^./, (c) => c.toLowerCase()))}. The rough estimate is not scored by the weekly check.` : "") +
    (u.need ? `${u.rough ? " " : ""}The usual week returns with ${esc(u.need)}.` : "") + `</p>`;
  /** The card's other limits, each with its own usual-week summary (or why it has none, or Off). Usual week only. */
  const meterForecastsHtml = (items) => ui.view !== "usual" || !items.length ? "" : `<dl class="meter-forecasts">` + items.map((x) =>
    `<div${x.off ? ' class="off"' : ""}><dt>${x.rough ? "Rough estimate" : "Usual week"}, ${esc(x.name)}</dt><dd><b>${esc(x.value)}</b>${x.sub ? ` <span class="sub">${esc(cap1(x.sub))}</span>` : ""}</dd>` +
    (x.basis ? `<dd class="sub">${x.rough ? "Based on" : "Learned from"} ${esc(x.basis.value)}, ${esc(x.basis.sub)}</dd>` : "") +
    (x.rough || x.need ? `<dd>${fallbackHtml(x)}</dd>` : "") +
    (x.rows ? `<dd>${accuracyHtml(x.rows)}</dd>` : "") + `</div>`).join("") + `</dl>`;
  const stat = (label, value, sub) => `<div><dt>${esc(label)}</dt><dd>${value}</dd>${sub ? `<dd class="sub">${esc(sub)}</dd>` : ""}</div>`;
  function readNote(lab) {
    if (lab.hand) return `<span class="read">${esc(lab.why)}</span>`;
    if (lab.auto) {
      // The last good automatic read and what became of the latest attempt, always both when they differ.
      const sent = !lab.fresh && Number.isFinite(lab.sentAt) && !(lab.sentAt <= lab.read);
      const last = sent ? `${lab.refreshFailed ? "Last read" : "T3 Code read"} ${hm(lab.sentAt)}`
        : Number.isFinite(lab.read) ? `read automatically ${hm(lab.read)}${lab.fresh ? "" : `, ${span(lab.now - lab.read)} ago`}` : "no reading yet";
      const failed = Number.isFinite(lab.failedAt) ? `; the ${hm(lab.failedAt)} read failed: ${lab.failWords}` : "";
      return (lab.fresh || sent && !lab.refreshFailed) && !failed ? `<span class="read">${esc(last)}</span>` : `<span class="read stale">${ICON.clock}${esc(last + failed)}</span>`;
    }
    if (lab.id === "claude" && lab.freshness && !lab.freshness.fresh)
      return `<span class="read stale">${ICON.clock}oldest read ${Number.isFinite(lab.oldest) ? esc(hm(lab.oldest)) : "time unknown"}</span>`;
    if (lab.id !== "claude" && lab.why) return `<span class="read stale">${ICON.clock}${esc(lab.why)}</span>`;
    return `<span class="read">read ${Number.isFinite(lab.read) ? esc(hm(lab.read)) : "time unknown"}</span>`;
  }
  /** "72.6%": agy's own precision, one decimal, no ".0". */
  const pct1 = (n) => `${r1(n)}%`;
  const AGY_OFF = { weekly: "Off until the weekly limit refreshes", unknown: "Switched off in agy" };
  function agyMeterHtml(label, m, now) {
    // Disabled, unreported and never-read meters use a status line in place of a figure and bar.
    if (m.off || (m.left === null && !m.refreshed)) {
      const status = m.missing ? "No reading of this window yet" : m.off ? AGY_OFF[m.off] || AGY_OFF.unknown : "Not reported";
      const age = m.old && Number.isFinite(m.at) ? `<p class="agy-when"><span class="stale">${ICON.clock}as of the read ${esc(span(now - m.at))} ago</span></p>` : "";
      return `<div class="agy-meter off"><span class="agy-label">${esc(label)}</span><p class="agy-off">${esc(status)}</p>${age}</div>`;
    }
    const value = m.refreshed ? `<span class="big none">Refreshed</span>` : `<span class="big">${pct1(m.left)}</span><span class="of">left</span>`;
    // An old window says how old first: its number is what agy said then, not now.
    const aged = m.old ? `<span class="stale">${ICON.clock}read ${esc(span(now - m.at))} ago</span> · ` : m.via ? `${esc(m.via)} read ${esc(hm(m.at))} · ` : "";
    const when = aged + (m.refreshed ? `refreshed ${esc(fullDay(m.reset))}; the next read shows it`
      : m.idle ? "not started: it starts at the next use"
      : Number.isFinite(m.reset) ? `refreshes ${esc(fullDay(m.reset))} · in ${esc(span(m.reset - now))}`
      : m.left >= 100 ? "Quota available" : "no refresh time shown");
    const fill = m.left === null ? 0 : Math.max(0, Math.min(100, m.left));
    return `<div class="agy-meter"><span class="agy-label">${esc(label)}</span><div class="figure">${value}</div>
      <div class="bar agy-bar${m.left !== null && m.left <= 15 ? " low" : ""}" role="img" aria-label="${esc(label)}: ${m.left === null ? "not read since its refresh" : pct1(m.left) + " left"}"><i data-w="${fill}"></i></div>
      <p class="agy-when">${when}</p></div>`;
  }
  /** One limit in Antigravity's meter shape: its name, what is left, a bar, and its reset or why there is no number.
   * `m` is a meter in % USED ({pct, reset_at, state, age_s, words}); `cap` is the pool's ceiling (200% for two accounts).
   * A limit the provider has but nobody reads (`quiet`) is a plain line. A reported 0% is a reading like any other. */
  function meterTile(label, m, now, cap = 100) {
    if (m.quiet) return `<div class="agy-meter off"><span class="agy-label">${esc(label)}</span><p class="agy-off">${esc(m.quiet)}</p></div>`;
    // A reading that is not current: the card's head already says since when, so the tile only says so.
    if ((m.pct === null || m.pct === undefined) && m.state === "not-current")
      return `<div class="agy-meter off"><span class="agy-label">${esc(label)}</span><p class="agy-off">Not current</p></div>`;
    if (m.pct === null || m.pct === undefined) {
      const why = m.state === "not-current" ? "not current" : "nothing read yet";
      return `<div class="agy-meter"><span class="agy-label">${esc(label)}</span><div class="figure"><span class="big none">No reading</span></div><p class="agy-when">${esc(why)}</p></div>`;
    }
    const left = cap - m.pct, z = ms(m.reset_at), of = cap === 100 ? "left" : `left of ${cap}%`;
    const when = m.state === "inferred-full" ? esc(inferenceWords(m)) + (Number.isFinite(z) ? `; resets ${esc(fullDay(z))}` : "")
      : m.state === "stale" ? `<span class="stale">${ICON.clock}read ${esc(span((m.age_s || 0) * 1000))} ago</span>`
      : m.when ? esc(m.when)
      : heldWords(m) ? esc(heldWords(m))
      : Number.isFinite(z) ? (z > now ? `resets ${esc(fullDay(z))} · in ${esc(span(z - now))}` : `reset ${esc(fullDay(z))}`) : "reset time unknown";
    return `<div class="agy-meter"><span class="agy-label">${esc(label)}</span><div class="figure"><span class="big">${r0(left)}%</span><span class="of">${of}</span></div>
      <div class="bar agy-bar${left / cap <= 0.15 ? " low" : ""}" role="img" aria-label="${esc(label)}: ${r0(left)}% ${of}"><i data-w="${Math.max(0, Math.min(100, left / cap * 100))}"></i></div>
      <p class="agy-when">${m.basis === "measured" && m.source !== "vendor" ? "Measured · " : ""}${when}</p></div>`;
  }
  /**
   * The pooled Fable tile: the current total, then one bar segment and one row per account in its own units (% left of
   * its own allowance). A row keeps the account's reset beside its held or stale evidence. Anything out of the total
   * (dated, disabled, unread) is a hatched segment with its reason, never an empty (0%) one.
   */
  function fablePoolTile(label, p, now) {
    const head = `<span class="agy-label">${esc(label)}</span>`;
    const ago = (x) => span((x.age_s || 0) * 1000);
    const resetLine = (x) => Number.isFinite(x.reset) ? (x.reset > now ? `resets ${fullDay(x.reset)} · in ${span(x.reset - now)}` : `reset ${fullDay(x.reset)}`) : "reset time unknown";
    const VALUE = { dated: "Not current", disabled: "Disabled", unknown: "Not read" };
    const pieces = p.parts.map((x) => x.kind !== "current"
      ? `<span class="fable-seg out ${x.kind}"></span>`
      : `<span class="fable-seg bar${x.left <= 15 ? " low" : ""}"><i data-w="${Math.max(0, Math.min(100, x.left))}"></i></span>`).join("");
    const aria = p.parts.map((x) => `${x.label} ${x.kind === "current" ? r0(x.left) + "% left" : VALUE[x.kind].toLowerCase()}`).join(", ");
    const rows = p.parts.map((x) => {
      const value = x.kind === "current" ? `<span class="fable-val${x.left <= 15 ? " low" : ""}">${r0(x.left)}% left</span>`
        : `<span class="fable-val none">${VALUE[x.kind]}</span>`;
      const subs = x.kind === "current" ? [esc(resetLine(x)), ...(x.held ? [esc(x.held)] : [])]
        : x.kind === "dated" ? [`<span class="stale">${ICON.clock}Last read ${esc(ago(x))} ago: ${r0(x.last)}% left then. It may be out of date, so it is not in the total</span>`, esc(resetLine(x))]
        : x.kind === "disabled" ? [esc("Account disabled, so not in the total" + (x.last === null ? "" : `; last reading ${r0(x.last)}% left, read ${ago(x)} ago`)),
          ...(Number.isFinite(x.reset) ? [esc(resetLine(x))] : [])]
        : [esc(`${x.why}, so not in the total`), ...(x.reset > now ? [esc(resetLine(x))] : [])];
      return `<li><span class="fable-who">${esc(x.label)}</span>${value}${subs.map((t) => `<span class="fable-sub">${t}</span>`).join("")}</li>`;
    }).join("");
    const split = `<div class="fable-split" role="img" aria-label="${esc(label)} by account: ${esc(aria)}">${pieces}</div>`;
    const tail = `<ul class="fable-parts">${rows}</ul><p class="fable-units">Each account's own Fable allowance counts as 100%, whatever its size.</p>`;
    const all = p.total === 2 ? "either account" : "any account";
    if (p.left === null)
      return `<div class="agy-meter fable-pool">${head}<div class="figure"><span class="big none">No reading</span></div>` +
        `${split}<p class="agy-when">${p.parts.some((x) => x.kind !== "unknown") ? `nothing current on ${all}` : `nothing read on ${all}`}</p>${tail}</div>`;
    const of = p.current === p.total ? `left of ${p.cap}%` : `left of ${p.cap}% current`;
    const f = p.firstReset;
    const when = p.current < p.total ? `Current on ${p.current} of ${p.total} accounts`
      : !f ? "no reset time known"
      : f.complete ? `${f.label} resets first, ${fullDay(f.at)} · in ${span(f.at - now)}`
      : `Earliest known reset: ${f.label}, ${fullDay(f.at)} · in ${span(f.at - now)}`;
    return `<div class="agy-meter fable-pool">${head}<div class="figure"><span class="big">${r0(p.left)}%</span><span class="of">${of}</span></div>` +
      `${split}<p class="agy-when">${esc(when)}</p>${tail}</div>`;
  }
  const meters = (tiles) => `<div class="agy-meters">${tiles.join("")}</div>`;
  /** The stats row. Usual week (default): where the line ends, the reset, what it learned from, then the recent pace.
   * Recent pace: the earlier stats, unchanged. A stat that can only say "Unknown" is left out of a compact card. */
  function statsHtml(lab) {
    const st = lab.st;
    if (!st) return "";
    const resetStat = st.nextReset ? stat(lab.compact && lab.id !== "claude" ? "Resets" : "Next reset", (st.nextReset.gain ? `<b class="gain">${esc(st.nextReset.gain)}</b> ` : "") + esc(st.nextReset.value), st.nextReset.sub) : "";
    const pace = st.burn ? stat(`Recent pace, last ${wlabel()}`, esc(st.burn.value), st.burn.sub) : "";
    if (ui.view === "usual" && lab.usual) {
      const u = lab.usual.stats, head = u.rough ? "Rough estimate" : "Usual week";
      return stat(lab.usual.meter ? `${head}, ${lab.usual.meter}` : head, esc(u.outlook.value), u.outlook.sub) + (!lab.compact || st.nextReset.value !== "Unknown" || lab.poolId ? resetStat : "") +
        // The usual week's own basis only: a recent-pace stat here would name a lookback this view has no control for (#309 B1).
        (u.basis ? stat(u.rough ? "Based on" : "Learned from", esc(u.basis.value), u.basis.sub) : "");
    }
    const known = ([, x]) => !lab.compact || (x && x.value !== "Unknown");
    const firsts = lab.runwayStat ? [["Runway", st.poolEmpty]] : lab.id === "claude" ? [["Pool empty", st.poolEmpty], ["First empty", st.firstEmpty]]
      : [["Runs out", st.poolEmpty]];
    return firsts.filter(known).map(([k, x]) => stat(k, esc(x.value), x.sub)).join("") +
      (!lab.compact || st.nextReset.value !== "Unknown" || lab.poolId ? resetStat : "") + (!lab.compact || st.burn.value !== "Unknown" ? pace : "");
  }
  /** The chart, its legend and (usual week) its measured accuracy, or the one quiet line why there is no chart. */
  function appendChart(container, lab, rng, o) {
    const usual = ui.view === "usual", rough = usual && !!(lab.usual && lab.usual.rough);
    if (lab.compact) {
      // A stale reading already says why under its head; it gets no second "no chart" line.
      if (!(lab.stale && lab.id !== "claude")) container.insertAdjacentHTML("beforeend", `<p class="no-chart">${esc(lab.compact)}</p>`);
    } else if (lab.chart) {
      const wrap = document.createElement("div");
      wrap.className = "chart-wrap";
      wrap.innerHTML = `<svg class="chart" role="img" aria-label="${esc(o.aria)}"></svg><div class="tip" role="status"></div>`;
      container.appendChild(wrap);
      container.insertAdjacentHTML("beforeend", `<div class="legend"><span class="name">${esc(o.legend)}</span>
        <span class="k"><svg width="16" height="4" aria-hidden="true"><line x1="0" y1="2" x2="16" y2="2" stroke="var(--accent)" stroke-width="2"/></svg>Recorded</span>
        ${lab.chart.remaining.inferred ? `<span class="k inferred-key">Inferred since ${esc(dayHm(lab.chart.remaining.inferred[0].t))}</span>` : ""}
        ${lab.chart.remaining.held ? `<span class="k held-key"><svg width="16" height="4" aria-hidden="true"><line x1="1" y1="2" x2="15" y2="2" stroke="var(--accent)" stroke-width="2" stroke-opacity="0.45" stroke-linecap="round"/></svg>Held since ${esc(dayHm(lab.chart.remaining.held[0].t))}, no requests</span>` : ""}
        ${usual && !(lab.usual && lab.usual.line) ? "" // no dashed line is drawn, so the legend names none
          : rough ? `<span class="k"><svg width="16" height="4" aria-hidden="true"><line x1="1" y1="2" x2="16" y2="2" stroke="var(--accent)" stroke-width="2" stroke-linecap="round" stroke-dasharray="0.5 4.5"/></svg>Rough estimate ${lab.usual.line.method === "shared-pace" ? "from recent readings" : `at the last ${esc(String(lab.usual.line.lookback_hours))} h pace`}</span>`
          : `<span class="k"><svg width="16" height="4" aria-hidden="true"><line x1="0" y1="2" x2="16" y2="2" stroke="var(--accent)" stroke-width="2" stroke-dasharray="4 3"/></svg>${usual ? "Predicted from the usual week" + (lab.usual?.line?.inferred_from ? " · inferred start" : "") : `Projected at the last ${esc(wlabel())} pace`}</span>`}</div>`);
      ui.charts.push({ wrap, cfg: { id: o.id, color: `--${o.color || lab.id}`, T0: rng.T0, T1: rng.T1, now: rng.now, cap: lab.cap || 100,
        steps: lab.steps || [], remaining: lab.chart.remaining, drain: lab.chart.drain, drainCap: lab.chart.drainCap, gaps: lab.chart.gaps,
        note: lab.note, predicted: rough ? "rough estimate" : usual ? "usual week" : null, rough, second: ui.window !== "24h" } });
    }
    if (usual && lab.usual) container.insertAdjacentHTML("beforeend", fallbackHtml(lab.usual.stats));
    if (usual && lab.usual && lab.usual.rows) container.insertAdjacentHTML("beforeend", accuracyHtml(lab.usual.rows));
    else if (usual && lab.usual && lab.usual.words) container.insertAdjacentHTML("beforeend", `<div class="accuracy"><p>${esc(lab.usual.words)}</p></div>`);
  }
  /** The usual-week line served for one meter, or why there is none. */
  const served = (f, error) => f || { points: null, reason: error || "not enough history to predict yet" };
  /** Why a vendor meter has no line: its history read failed (and when, and when it tries again), or the server is older. */
  const forecastMissing = (failed, short) => {
    const at = failed && Date.parse(failed.failed_at);
    if (!failed) return "this server sends no usual-week line";
    // Short: one item of a card that says the time and the retry once, on its own line.
    return short ? "the forecast history did not load"
      : `the forecast history did not load${Number.isFinite(at) ? ` at ${hm(at)}` : ""}; the next refresh, within a minute, tries again`;
  };
  /** A vendor line names the reset of the meter it was made for. The page may have rebound since (that allowance reset):
   * a line for another allowance, or for one it cannot name, is not this meter's. Older servers name none.
   * The reset must match exactly: two allowances of one length can reset seconds apart, and each line is one's own. */
  function forecastFor(f, bound) {
    // No current reset (the server already gave no rough line for it) or an older server: as served.
    if (!f || !("current_reset" in f) || f.current_reset === null) return f;
    const made = ms(f.current_reset), shown = bound && bound.m ? ms(bound.m.reset_at) : NaN;
    if (Number.isFinite(made) && made === shown) return f;
    return { points: null, cause: "rebound", reason: Number.isFinite(shown)
      ? "the line was made for another allowance of this length, which has since reset; the next refresh, within a minute, redoes it for this one"
      : "it cannot tell which of this card's allowances the line was made for" };
  }
  const claudeForecast = () => {
    const fc = ui.data && ui.data.forecast;
    return { accounts: fc && Array.isArray(fc.accounts) ? fc.accounts : [], error: fc ? (fc.error ? "forecast history did not load" : null) : "this server sends no usual-week line" };
  };
  const sorters = { left: (a, b) => a.left - b.left, reset: (a, b) => a.reset - b.reset, runway: (a, b) => a.runway - b.runway };
  /** Items in the chosen sort order (stable), by their keys; "Default" keeps the source order. */
  function sorted(items, keys) {
    const by = sorters[ui.sort];
    return by ? items.map((x, i) => ({ x, i, k: keys(x) })).sort((a, b) => by(a.k, b.k) || a.i - b.i).map((e) => e.x) : items;
  }

  // Addresses live only in this mounted region after a deliberate reveal. Never in ui, attributes or storage.
  const identityResets = new Set();
  function clearIdentities() {
    for (const hide of identityResets) hide();
  }
  function identityControl(parent, provider, handle) {
    const line = document.createElement("div");
    line.className = "identity-line";
    const label = document.createElement("span"), value = document.createElement("span");
    value.id = "identity-" + provider;
    value.className = "identity-value";
    line.append(label, value);
    parent.append(line);
    if (provider === "antigravity" || !handle) {
      label.textContent = provider === "antigravity" ? "Antigravity does not report a sign-in email." :
        "No verified sign-in email from this provider.";
      return;
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn ghost identity-toggle";
    button.dataset.focus = "identity:" + provider;
    button.setAttribute("aria-controls", value.id);
    button.setAttribute("aria-label", "Reveal " + (provider === "claude" ? "Claude account" : provider === "cursor" ? "Grok Build" : "Codex") + " sign-in email");
    line.append(button);
    let request = null, open = false;
    const hide = () => {
      open = false;
      if (request) request.abort();
      request = null;
      value.replaceChildren();
      label.textContent = "Account " + handle.slice(0, 6).toUpperCase() + " · ••••••@••••••";
      button.textContent = "Reveal";
      button.setAttribute("aria-label", "Reveal sign-in email");
      button.setAttribute("aria-expanded", "false");
      button.removeAttribute("aria-busy");
      if (!line.isConnected) identityResets.delete(hide);
    };
    hide();
    identityResets.add(hide);
    button.addEventListener("click", async () => {
      if (open) { hide(); return; }
      open = true;
      const pending = new AbortController();
      request = pending;
      button.textContent = "Hide";
      button.setAttribute("aria-label", "Hide sign-in email");
      button.setAttribute("aria-expanded", "true");
      button.setAttribute("aria-busy", "true");
      label.textContent = "Reading identity…";
      try {
        const response = await fetch("/api/identity", { method: "POST", credentials: "same-origin", cache: "no-store",
          signal: pending.signal, headers: { "Content-Type": "application/json",
            "X-CSRF-Token": document.querySelector('meta[name="csrf-token"]').content },
          body: JSON.stringify({ provider, handle }) });
        const result = response.ok ? await response.json() : null;
        if (pending.signal.aborted || request !== pending || !line.isConnected) return;
        if (result && result.status === "available" && typeof result.email === "string") {
          label.textContent = "Signed in as";
          value.textContent = result.email;
        } else { hide(); label.textContent = "Identity unavailable. Could not verify this sign-in."; }
      } catch {
        if (request === pending && !pending.signal.aborted) { hide(); label.textContent = "Identity unavailable. Could not verify this sign-in."; }
      } finally {
        if (request === pending) { request = null; button.removeAttribute("aria-busy"); }
      }
    });
    line.addEventListener("keydown", e => {
      if (e.key === "Escape" && open) { e.preventDefault(); hide(); button.focus({ preventScroll: true }); }
    });
  }
  // Refresh usage: a real read from the provider's own passive source, Antigravity's agy usage --json for now.
  function refreshControl(parent, provider) {
    const note = agyRefreshWords(ui.refresh[provider]);
    const line = document.createElement("div");
    line.className = "refresh-line";
    const busy = !!(note && note.busy);
    line.innerHTML = `<button type="button" class="btn ghost refresh-usage" data-focus="refresh:${provider}" aria-describedby="refresh-${provider}"` +
      `${busy ? ' aria-busy="true" aria-disabled="true"' : ""}>${ICON.refresh}<span>${busy ? "Reading…" : "Refresh usage"}</span></button>` +
      `<span class="refresh-note${note && note.failed ? " stale" : ""}" id="refresh-${provider}">` +
      (note ? (note.failed ? ICON.clock : "") + esc(note.words) : "Asks agy for its quota now. Sends no prompt.") + `</span>`;
    line.querySelector("button").addEventListener("click", () => refreshProvider(provider));
    parent.append(line);
  }
  async function refreshProvider(provider) {
    if (ui.refresh[provider] && ui.refresh[provider].state === "running") return;
    const at = Date.now();
    ui.refresh[provider] = { state: "running", at };
    renderAll();
    announce("Reading Antigravity usage from agy.");
    // One collector call per click. A lost answer is reported as unknown and never retried on its own.
    let result = null, failure = null;
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 75e3);
    try {
      const response = await fetch("/api/refresh", { method: "POST", credentials: "same-origin", cache: "no-store", signal: ctl.signal,
        headers: { "Content-Type": "application/json", "X-CSRF-Token": document.querySelector('meta[name="csrf-token"]').content },
        body: JSON.stringify({ provider }) });
      if (response.ok) result = await response.json(); else failure = { status: response.status };
    } catch { failure = { lost: true }; } finally { clearTimeout(timer); }
    if (result && typeof result !== "object") { result = null; failure = { lost: true }; }
    // The server has dropped its copies, so this read carries what agy saved. Only Antigravity's part is taken from it.
    // It is ordered with page reads: a page read that started later and answered first stays (absence included).
    let applied = null, readback = null;
    if (result) {
      const seq = ++readSeq;
      const v = await loadVendors(false, undefined, uncached);
      const q = v && v.body && !v.body.error ? v.body.agy_quota : undefined;
      if (q === undefined) readback = "failed";
      else if (seq < ui.agyAt) readback = "replaced";
      else {
        const card = keepAgy(ui.vendors && ui.vendors.agy_quota, q ?? null, seq, ui.agyAt);
        ui.vendors = { ...(ui.vendors || {}), agy_quota: card };
        ui.agyAt = seq;
        // Refreshed only when the card holds this readback's own usable reading, from agy's read or later.
        readback = card !== q ? "older" : !usableAgy(q) ? "absent" : ms(q.read_at) < ms(result.read_at) ? "older" : null;
      }
      applied = readback === null;
    }
    const kept = ui.vendors && ui.vendors.agy_quota;
    ui.refresh[provider] = { state: "done", at, result, failure, applied, readback, shown: usableAgy(kept) ? ms(kept.read_at) : null };
    renderAll();
    announce(agyRefreshWords(ui.refresh[provider]).words);
  }
  if (PAGE === "usage") {
    document.addEventListener("visibilitychange", () => { if (document.hidden) clearIdentities(); });
    root.addEventListener("pagehide", clearIdentities);
  }

  function claudeBody(body, lab, rng, data) {
    const now = rng.now;
    const models = sorted(lab.models, (m) => sortKeys({ cap: 100, used: m.acct.weekly.pct, models: [m] }, now));
    if (ui.claudeView !== "pool" && !models.some((m) => m.acct.credential === ui.claudeView)) {
      ui.claudeView = "pool";
      announce("That account is no longer listed. Showing all Claude accounts together.");
    }
    const poolWord = models.length === 2 ? "Both accounts" : "All accounts";
    const chip = (key, label, name) => `<button type="button" class="chip" data-acct="${esc(key)}" data-focus="acct:${esc(key)}"` +
      `${name ? ` data-name="${esc(name.toLowerCase())}"` : ""} aria-pressed="${ui.claudeView === key}">${esc(label)}</button>`;
    body.insertAdjacentHTML("beforeend", `<div class="acct-switch" role="group" aria-label="Show Claude usage for">` +
      chip("pool", poolWord) + models.map((m) => chip(m.acct.credential, m.acct.label, m.acct.label)).join("") + `</div>`);
    for (const b of body.querySelectorAll(".acct-switch button")) b.addEventListener("click", () => {
      if (ui.claudeView === b.dataset.acct) return;
      ui.claudeView = b.dataset.acct;
      renderAll();
    });
    const fc = claudeForecast();
    const forecastOf = (m, meter) => { const x = fc.accounts.find((a) => a.credential === m.acct.credential); return x && x[meter]; };
    const weeklyOf = (m) => forecastOf(m, "weekly");
    const section = document.createElement("div");
    section.className = "acct-view";
    body.appendChild(section);
    if (ui.claudeView === "pool") {
      const fs = lab.models.map(weeklyOf);
      const missing = lab.models.find((m, i) => !fs[i] || !fs[i].points);
      const shared = data.prediction;
      const f = !shared && lab.pool && !missing ? sumForecasts(fs, lab.pool.split) : null;
      const miss = missing && (weeklyOf(missing) || {});
      const why = fc.error || (missing ? `${missing.acct.label}: ${miss.reason ? whyWords(miss).replace(/^./, (c) => c.toLowerCase()) : "no usual-week line"}` : shared ? "the usual week is calculated for each account separately" : "the pooled total needs every account's reading");
      // Older responses carried only per-account forecast lines.
      const noRough = lab.models.find((m, i) => !(fs[i] && fs[i].rough && fs[i].rough.points));
      const rough = shared || (!f && lab.pool && !noRough ? sumForecasts(fs.map((x) => x.rough), lab.pool.split, lab.models.map((m) => m.acct.label))
        : !f && noRough ? { method: "recent-pace", points: null,
          reason: `${noRough.acct.label}: ${((fs[lab.models.indexOf(noRough)] || {}).rough || {}).reason || "no rough estimate served"}` } : null);
      const shown = shownLab(lab, f || { points: null, reason: why, words: why, rough, next: !shared && miss && miss.next ? `${miss.next} for ${missing.acct.label}` : null }, rng, null, `weekly limit, ${poolWord.toLowerCase()}`);
      if (shown.usual && !shown.usual.rough && !shared) { shown.usual.words = "Accuracy is measured for each account on its own; choose an account to see its record."; shown.usual.rows = null; }
      const notes = shared && ui.view === "usual"
        ? lab.notes.filter((n) => !n.startsWith("Pool demand unknown") && !n.startsWith("Recent pace comparison")) : lab.notes;
      const figNote = lab.freshness && !lab.freshness.fresh ? `<p class="fig-note stale">${ICON.clock}${esc(lab.freshness.words)}</p>` : "";
      // The pool has no single reset: the tile names the first account to reset.
      const first = lab.models.map((m) => ({ m, z: ms(m.acct.weekly.reset_at) })).filter((x) => Number.isFinite(x.z) && x.z > now)
        .sort((a, b) => a.z - b.z)[0];
      const when = first ? `${first.m.acct.label} resets first, ${fullDay(first.z)} · in ${span(first.z - now)}` : "no account reset known";
      section.insertAdjacentHTML("beforeend", meters([meterTile(`Weekly limit, ${poolWord.toLowerCase()}`,
        { pct: lab.used, state: lab.used === null ? "none" : "fresh", reset_at: null, when }, now, lab.cap),
        fablePoolTile(`Fable weekly limit, ${poolWord.toLowerCase()}`, fablePool(lab.models.map((m) => m.acct), now), now)]) + figNote +
        `<dl class="stats">${statsHtml(shown)}</dl>` +
        ([...(lab.caveats || []), ...(notes || [])].length ? `<p class="lab-note">${esc([...(lab.caveats || []), ...(notes || [])].join("; "))}.</p>` : ""));
      appendChart(section, shown, rng, { id: "claude", aria: "Claude: pool percent left, recorded and predicted", legend: "Pool" });
      return;
    }
    const model = lab.models.find((m) => m.acct.credential === ui.claudeView);
    const acct = model.acct, read = ms(acct.read_at);
    identityControl(section, "claude", acct.account_handle);
    const routingNote = lab.pool?.fillFirst ? lab.notes.join("; ") : null;
    const own = served(weeklyOf(model), fc.error);
    const predicted = data.prediction?.accounts.find((a) => a.id === acct.credential);
    const fallback = predicted && (predicted.points || !own.rough?.points)
      ? { ...own, rough: { ...predicted, reason: predicted.points ? null : own.rough?.reason || data.prediction.reason } }
      : own;
    const shown = shownLab(accountLab(model, rng, ui.view === "pace" ? lab.pool : null), fallback, rng, undefined, "weekly limit");
    // The hub sends no Fable entitlement signal: an unread Fable meter is unread, never "not on this account".
    const fable = acct.fable || { state: "none", pct: null };
    const unread = fable.pct === null || fable.pct === undefined;
    // Fable's own line and error, never the weekly one; an unread meter has no prediction and says why.
    const others = [meterForecast("Fable weekly limit", served(forecastOf(model, "fable"), fc.error), 100, now,
      unread ? { missing: "no Fable reading on this account yet" } : null)];
    section.insertAdjacentHTML("beforeend", `<p class="acct-meta">${esc(servesWords(acct, data.routing, data.accounts))} · ` +
      `${Number.isFinite(read) ? "read " + esc(span(now - read)) + " ago" : "never read"}</p>` +
      (routingNote ? `<p class="lab-note">${esc(routingNote)}.</p>` : "") +
      meters([meterTile("Weekly limit", acct.weekly, now), meterTile("Fable weekly limit", fable, now),
        meterTile("5-hour limit", { quiet: "Not reported by the hub" }, now)]) + `<dl class="stats">${statsHtml(shown)}</dl>`);
    appendChart(section, shown, rng, { id: `claude-${acct.credential}`, aria: `${acct.label}: weekly percent left, recorded and predicted`, legend: "Weekly" });
    section.insertAdjacentHTML("beforeend", meterForecastsHtml(others));
  }
  function servesWords(acct, routing, accounts) {
    const fableAcct = (accounts || []).find((a) => a.role === "fable");
    if (acct.role === "fable") return "Serves Fable only";
    if (acct.role === "other") return "Serves Opus, Sonnet and Haiku" + (fableAcct && routing && routing.spill ? `; moves to ${fableAcct.label} when out` : "");
    return "Serves all Claude models by priority";
  }
  /** Antigravity read from agy: per pool, its models, its two meters, then (with 2 h of readings) the weekly line. */
  function agyBody(body, lab, rng) {
    const forecast = ui.vendors && ui.vendors.agy_quota && ui.vendors.agy_quota.forecast;
    const failed = !forecast && ui.vendors && ui.vendors.agy_quota && ui.vendors.agy_quota.forecast_error;
    for (const pool of sorted(lab.pools, (p) => ({ left: p.used === null ? Infinity : 1 - p.used / 100, reset: Number.isFinite(p.weekly.reset) ? p.weekly.reset : Infinity, runway: Infinity }))) {
      const section = document.createElement("section");
      section.className = "vendor-pool agy-pool";
      section.dataset.name = pool.name.toLowerCase();
      const own = (meter) => served(forecast && forecast[pool.poolId] && forecast[pool.poolId][meter], forecast ? null : forecastMissing(failed, true));
      const shown = shownLab(pool.chart, own("weekly"), rng, undefined, "weekly limit");
      // The five-hour limit's own line and error; off while agy shows it as off.
      const five = meterForecast("five-hour limit", own("five_hour"), 100, rng.now, pool.five.off ? { off: AGY_OFF[pool.five.off] || AGY_OFF.unknown } : null);
      section.innerHTML = `<div class="lab-head"><h3>${esc(pool.name)}</h3></div>
        ${pool.models.length ? `<p class="agy-models">${esc(pool.models.join(", "))}</p>` : ""}
        ${meters([agyMeterHtml("Weekly", pool.weekly, rng.now), agyMeterHtml("Five-hour", pool.five, rng.now)])}
        ${pool.chart.compact ? "" : `<dl class="stats">${statsHtml({ ...shown, compact: true })}</dl>`}`;
      if (!pool.chart.compact) appendChart(section, shown, rng, { id: `antigravity-agy-${pool.poolId}`, color: "antigravity",
        aria: `${pool.name}: weekly percent left, recorded and predicted`, legend: "Weekly" });
      // A pool with under 2 h of recorded readings draws no chart or stats row, but its weekly forecast state (line, rough
      // estimate, or why not and what it needs) is still said, on its own, beside the five-hour one.
      const weekly = pool.chart.compact ? [meterForecast("weekly limit", own("weekly"), 100, rng.now,
        pool.weekly.off ? { off: AGY_OFF[pool.weekly.off] || AGY_OFF.unknown } : null)] : [];
      section.insertAdjacentHTML("beforeend", meterForecastsHtml([...weekly, five]));
      body.appendChild(section);
    }
    // One quiet line for the whole card, not one per pool: the failed read with its retry, or (only after a good read)
    // that the recorded lines are still filling.
    if (failed) body.insertAdjacentHTML("beforeend", `<p class="no-chart">${esc(cap1(forecastMissing(failed)))}.</p>`);
    else if (lab.fresh && lab.pools.length && lab.pools.every((p) => p.chart.compact))
      body.insertAdjacentHTML("beforeend", `<p class="no-chart">The recorded weekly line per pool appears after 2 h of automatic readings.</p>`);
  }
  function appendHandMeter(section, pool) {
    if (pool.why) {
      section.insertAdjacentHTML("beforeend", `<p class="lab-note">${esc(pool.why)}</p>`);
      return;
    }
    const window = handWindowLabel(pool.window);
    const knownReset = Number.isFinite(pool.reset);
    const reset = knownReset ? fullDay(pool.reset) : "Time unknown";
    const resetStat = knownReset || pool.used > 0 ? stat(`${window} reset`, esc(reset)) : "";
    const expired = pool.expiredWindow ? `${handWindowLabel(pool.expiredWindow)} window reset since the last hand reading` : "";
    section.insertAdjacentHTML("beforeend", `
      <div class="lab-top">
        <div class="figure"><span class="big">${r0(pool.cap - pool.used)}%</span><span class="of">left (${esc(window.toLowerCase())})</span></div>
        ${resetStat ? `<dl class="stats">${resetStat}</dl>` : ""}
      </div>
      ${expired ? `<p class="lab-note">${esc(expired)}</p>` : ""}`);
  }
  /** Codex, Grok Build, and Antigravity's older sources: one tile per window it reports, stats and the chart. */
  function vendorBody(body, lab, rng) {
    const now = Number.isFinite(lab.at) ? lab.at : rng.now;
    const r = ui.vendors && ui.vendors.vendors ? ui.vendors.vendors[lab.id] : null;
    if (lab.pools) {
      for (const pool of lab.pools) {
        const section = document.createElement("section");
        section.className = "vendor-pool" + (pool.compact ? " compact" : "");
        section.dataset.name = pool.name.toLowerCase();
        section.innerHTML = `<div class="lab-head"><h3>${esc(pool.name)}</h3>${pool.stale ? readNote(pool) : ""}</div>`;
        if (lab.hand) appendHandMeter(section, pool);
        else if (!pool.stale) {
          const shown = shownLab(pool, { points: null, reason: "no usual-week line for this older reading source" }, rng, null);
          section.insertAdjacentHTML("beforeend", meters([meterTile(pool.window === "5h" ? "5-hour limit" : "Weekly limit",
            { pct: pool.used, reset_at: Number.isFinite(pool.reset) ? new Date(pool.reset).toISOString() : null, state: "fresh" }, now)]) +
            `<dl class="stats">${statsHtml(shown)}</dl>`);
          appendChart(section, shown, rng, { id: `${lab.id}-${pool.poolId}`, aria: `${pool.name}: percent left, recorded and predicted`, legend: "Weekly" });
        }
        body.appendChild(section);
      }
      return;
    }
    const limits = vendorLimits(lab, r, now);
    body.insertAdjacentHTML("beforeend", meters(limits.map((l) => meterTile(l.head, l.m, now))) + allowancesHtml(lab, r, now, ui.openAllowances));
    const breakdown = body.querySelector(".allowances");
    if (breakdown) breakdown.addEventListener("toggle", () => { ui.openAllowances = breakdown.open; });
    if (lab.stale) return;
    // The line for the window this card binds now (the browser may have moved on from an expired one), never another's.
    const bound = boundLimit(lab, limits);
    const f = r && r.forecasts ? forecastFor(r.forecasts[lab.window || "other"], bound) : null;
    const shown = shownLab(lab, served(f, r && r.forecasts ? "no readings recorded for this limit yet" : forecastMissing(r && r.forecasts_error)), rng,
      undefined, bound ? bound.head.charAt(0).toLowerCase() + bound.head.slice(1) : "tightest limit");
    body.insertAdjacentHTML("beforeend", `<dl class="stats">${statsHtml(shown)}</dl>`);
    appendChart(body, shown, rng, { id: lab.id, aria: `${lab.name}: percent left, recorded and predicted`, legend: chartLegend(lab, limits, bound) });
    // Only the tightest limit's readings are recorded: the other limits say so instead of borrowing its line.
    body.insertAdjacentHTML("beforeend", meterForecastsHtml(limits.filter((l) => l !== bound).map((l) =>
      meterForecast(l.head.charAt(0).toLowerCase() + l.head.slice(1), null, 100, now,
        l.m.pct === null ? { missing: "no current reading" }
          : { untracked: "only the tightest limit's readings are recorded" }))));
  }
  /** The one line a collapsed card keeps: what is left and the next reset. */
  function summaryWords(lab) {
    if (lab.error) return lab.error;
    if (lab.hand) return "Hand reading";
    const left = lab.used === null || lab.used === undefined ? null : lab.cap - lab.used;
    const nr = lab.st && lab.st.nextReset;
    const row = !lab.auto && lab.id !== "claude" && ui.vendors && ui.vendors.vendors ? ui.vendors.vendors[lab.id] : null;
    return (left === null ? "No reading" : `${r0(left)}% left${lab.inferred ? " · inferred" : ""}` + (lab.cap !== 100 ? ` of ${lab.cap}%` : "")) +
      (nr && nr.value && nr.value !== "Unknown" ? ` · next reset ${nr.value}` : "") + (row && row.read_on === "m1" ? " · read on the M1" : "");
  }
  function cardFor(lab, rng, data) {
    const card = document.createElement("article");
    card.className = "card lab" + (lab.stale && lab.used === null ? " stale" : "") + (lab.compact ? " compact" : "") + (lab.hand ? " hand-reading" : "");
    card.dataset.lab = lab.id;
    card.dataset.names = [lab.name, ...(lab.models || []).map((m) => m.acct.label), ...(lab.pools || []).map((p) => p.name)].join("\n").toLowerCase();
    card.style.setProperty("--accent", `var(--${lab.id})`);
    const collapsed = !!ui.collapsed[lab.id];
    card.innerHTML = `<div class="lab-head">${markSvg(lab.id)}<h2>${esc(lab.name)}</h2><span class="count">${plural(lab.count, "account")}</span>
      ${lab.error ? "" : readNote(lab)}<button class="collapse" type="button" data-focus="collapse:${lab.id}" aria-controls="body-${lab.id}" aria-expanded="${!collapsed}">${collapsed ? "Expand" : "Collapse"}${ICON.up}</button></div>
      <p class="lab-summary"${collapsed ? "" : " hidden"}>${esc(summaryWords(lab))}</p><div class="lab-body" id="body-${lab.id}"${collapsed ? " hidden" : ""}></div>`;
    const body = card.querySelector(".lab-body"), toggle = card.querySelector(".collapse");
    toggle.addEventListener("click", () => {
      const shut = !ui.collapsed[lab.id];
      if (shut) clearIdentities();
      ui.collapsed[lab.id] = shut;
      body.hidden = shut;
      card.querySelector(".lab-summary").hidden = !shut;
      toggle.setAttribute("aria-expanded", String(!shut));
      toggle.firstChild.textContent = shut ? "Expand" : "Collapse";
      if (!shut) redraw();
    });
    if (lab.id !== "claude") {
      const row = ui.vendors && ui.vendors.vendors && ui.vendors.vendors[lab.id];
      // Which Mac took this reading, only when it is not the usual M4 transfer: the card never switches account silently.
      if (!lab.auto && row?.mac_note) body.insertAdjacentHTML("beforeend", `<p class="lab-note mac-note">${esc(row.mac_note)}</p>`);
      identityControl(body, lab.id, row?.account_handle);
    }
    if (lab.id === "antigravity") refreshControl(body, lab.id);
    if (lab.error) body.insertAdjacentHTML("beforeend", `<p class="problem">${esc(lab.error)}</p>`);
    else if (lab.id === "claude") claudeBody(body, lab, rng, data);
    else if (lab.auto) agyBody(body, lab, rng);
    else vendorBody(body, lab, rng);
    for (const i of card.querySelectorAll(".bar i")) i.style.width = i.dataset.w + "%";
    return card;
  }
  /** Says something to a screen reader without moving focus (the polite live region beside the cards). */
  function announce(words) {
    const live = $("cards-announce");
    if (live) live.textContent = words;
  }

  // ---------- render: tabs, search and filter ----------
  function renderTabs(labs) {
    const total = labs.reduce((n, l) => n + l.count, 0);
    const tabs = [["all", "All", total, null], ...labs.map((l) => [l.id, l.name, l.count, `var(--${l.id})`])];
    $("provider-tabs").replaceChildren(...tabs.map(([id, label, n, color]) => {
      const b = document.createElement("button");
      b.className = "tab"; b.type = "button"; b.setAttribute("role", "tab"); b.dataset.lab = id; b.dataset.focus = "tab:" + id;
      b.setAttribute("aria-selected", String(ui.lab === id));
      b.innerHTML = (color ? markSvg(id) : `<svg viewBox="0 0 16 16" aria-hidden="true" class="lab-mark all"><rect x="2" y="2" width="5" height="5" rx="1.5"/><rect x="9" y="2" width="5" height="5" rx="1.5"/><rect x="2" y="9" width="5" height="5" rx="1.5"/><rect x="9" y="9" width="5" height="5" rx="1.5"/></svg>`) +
        `${esc(label)} <span class="n">${n}</span>`;
      if (color) b.style.setProperty("--accent", color);
      b.addEventListener("click", () => {
        ui.lab = id;
        for (const t of $("provider-tabs").children) t.setAttribute("aria-selected", String(t.dataset.lab === id));
        applyFilter();
      });
      return b;
    }));
  }
  /** Tabs pick a provider; the search narrows cards, Claude accounts and Antigravity pools by name. Never the chosen account. */
  function applyFilter() {
    clearIdentities();
    const q = PAGE === "usage" ? ui.search.trim().toLowerCase() : "";
    let shown = 0;
    for (const el of document.querySelectorAll("#limits [data-lab]")) {
      const names = el.dataset.names || "", own = names.split("\n")[0];
      el.hidden = !((ui.lab === "all" || el.dataset.lab === ui.lab) && (!q || names.includes(q)));
      if (!el.hidden) shown++;
      for (const x of el.querySelectorAll("[data-name]"))
        x.hidden = !!q && !own.includes(q) && !x.dataset.name.includes(q) && x.getAttribute("aria-pressed") !== "true";
    }
    const empty = $("cards-empty");
    if (empty) {
      empty.hidden = !q || shown > 0;
      empty.textContent = q && !shown ? `No provider or account matches “${ui.search.trim()}”.` : "";
    }
    redraw();
  }
  function redraw() {
    for (const entry of ui.charts) {
      if (entry.redraw) entry.redraw();
      else if (!entry.wrap.closest("[hidden]")) drawChart(entry.wrap, entry.cfg);
    }
  }
  /** The control that had focus, by its stable key, so a re-render can give focus back to its replacement. */
  const focusKey = () => {
    const a = document.activeElement, el = a && a.closest ? a.closest("[data-focus]") : null;
    return el ? el.dataset.focus : null;
  };
  function restoreFocus(key) {
    if (!key) return;
    const a = document.activeElement;
    if (a && a !== document.body && a.isConnected) return;
    const find = (k) => [...document.querySelectorAll("[data-focus]")].find((el) => el.dataset.focus === k && !el.closest("[hidden]"));
    const el = find(key) || (key.startsWith("acct:") ? find("acct:pool") : null);
    if (el) el.focus({ preventScroll: true });
  }

  // ---------- page: agents per Mac ----------
  // Question: how many agents is each Mac running right now, and is that a busy hour for it?
  // The one number: agents working now, per Mac. Form: that number as the headline, the last hour beside it, then the
  // columns of the chosen span (one per hour on 7 d, per six hours on 30 d, the current one in full ink) on one y scale
  // shared by both Macs, or one chart of the two Macs as one ("Both Macs").
  function renderAgents(agents) {
    const host = $("macs");
    // A keyboard reader's place survives the minute's re-read: the same Mac's chart keeps focus at the same hour.
    const had = host.contains(document.activeElement) && document.activeElement.dataset.mac
      ? { mac: document.activeElement.dataset.mac, key: document.activeElement.dataset.key } : null;
    host.replaceChildren();
    if (!agents || agents.error) {
      host.innerHTML = `<p class="empty">Agent counts did not load. Refresh to try again.</p>`;
      return;
    }
    // Both Macs: one chart of the total, where a conversation seen on both Macs counts once (an older answer has no total).
    const both = ui.macs === "both" && agents.both;
    const list = both ? [agents.both] : agents.macs;
    const spanId = agents.span || "7d", over = (AGENT_SPANS[spanId] || AGENT_SPANS["7d"]).over;
    // One left scale for every card: 0, the middle and a top that halves to a whole number.
    const max = Math.max(2, Math.ceil(Math.max(1, ...list.map((m) => m.peak)) / 2) * 2);
    // The total is less than the two cards added up when a conversation ran on both Macs: say by how many.
    const onBoth = (mac, key) => {
      if (mac.mac !== "both") return "";
      const sum = agents.macs.reduce((n, m) => n + (Number(m[key]) || 0), 0), shared = sum - mac[key];
      return shared > 0 ? ` (${shared} on both)` : "";
    };
    for (const mac of list) {
      const bh = mac.bucket_hours || 1, title = mac.mac === "both" ? mac.name : mac.name + " Mac";
      const card = document.createElement("article");
      card.className = "card mac";
      card.innerHTML = `
        <div class="mac-body">
          <div class="mac-now">
            <h2>${esc(title)}</h2>
            <div class="figure"><span class="big">${mac.running_now}</span><span class="of">working now${onBoth(mac, "running_now")}</span></div>
            <p class="mac-hour"><b>${mac.last_hour}</b> in the last hour${onBoth(mac, "last_hour")}</p>
          </div>
          <div class="bars-wrap"><div class="bars-head">${peakPill(mac, bh)}</div><svg class="bars" role="img" tabindex="0" data-mac="${esc(mac.name)}" aria-label="${esc(title)}: conversations active in each ${bh === 1 ? "hour" : bh + " hours"} over the ${over}, most ${mac.peak}. Use the arrow keys to read each bar."></svg><div class="tip" role="status"></div><p class="bars-cap">${esc(agentsCaption(spanId, bh, mac.mac === "both", agents.kept_days))}</p></div>
        </div>
        ${mac.stale ? `<p class="warn">${ICON.warn}${esc(mac.words)}</p>` : ""}`;
      host.appendChild(card);
      const svg = card.querySelector("svg"), tip = card.querySelector(".tip");
      const start = ms(mac.hours_start), step = bh * H;
      // The keyboard cursor: ←/→ (Home/End) move the same band and tooltip as the pointer. `show` is set by each draw.
      // A kept place past the last bar (a switch from 7 d's 168 bars to 30 d's 120) lands on the last bar.
      let key = had?.mac === mac.name && had.key ? Math.min(Number(had.key), mac.hours.length - 1) : null, show = () => {}, hide = () => {};
      svg.addEventListener("focus", () => { key ??= mac.hours.length - 1; svg.dataset.key = key; show(key); });
      svg.addEventListener("blur", () => hide());
      svg.addEventListener("keydown", (e) => {
        const n = mac.hours.length, i = key ?? n - 1;
        const to = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: n - 1 }[e.key];
        if (to === undefined) return;
        e.preventDefault();
        key = Math.max(0, Math.min(n - 1, to));
        svg.dataset.key = key;
        show(key);
      });
      const draw = () => {
        // D2's chart grammar: the scale on the left (0, middle, top) over hairline grid lines, the bars, then the dates under
        // them on two lines (day, date) with "Now" and the clock at the right end.
        const W = svg.clientWidth, Hh = svg.clientHeight, top = 8, padL = 30, base = Hh - 34;
        if (!W) return;
        svg.setAttribute("viewBox", `0 0 ${W} ${Hh}`);
        svg.replaceChildren();
        const n = mac.hours.length, plot = W - padL, slot = plot / n;
        const y = (v) => base - (v / max) * (base - top);
        const xAt = (t) => padL + ((t - start) / step) * slot;
        for (const v of [0, max / 2, max]) {
          svgEl("line", { x1: padL, x2: W, y1: y(v), y2: y(v), class: v === 0 ? "base" : "grid", "shape-rendering": "crispEdges" }, svg);
          svgEl("text", { x: padL - 8, y: y(v) + 4, "text-anchor": "end" }, svg).textContent = v;
        }
        const band = svgEl("rect", { y: top, width: slot, height: base - top, fill: "rgba(255,255,255,0.06)", opacity: 0 }, svg);
        let peakI = 0;
        mac.hours.forEach((a, i) => {
          if (a > mac.hours[peakI]) peakI = i;
          if (!a) return;
          const h = Math.max(1.5, base - y(a)), inset = i === n - 1 ? 1 : 0.5;
          svgEl("rect", { x: padL + i * slot + inset, y: base - h + (inset - 0.5), width: Math.max(1, slot - 2 * inset), height: h - (inset - 0.5),
            rx: Math.min(1.5, slot / 3), class: i === n - 1 ? "col-bar so-far" : "col-bar" }, svg);
        });
        // The peak is named in the header; on the plot only a small dot above its bar marks it.
        if (mac.hours[peakI] > 0) svgEl("circle", { class: "peak-dot", cx: padL + (peakI + 0.5) * slot, cy: y(mac.hours[peakI]) - 5, r: 2.2 }, svg);
        // A date under a midnight while a day is wide enough for "3 Nov"; on 30 days or a phone, every 2nd, 3rd… day.
        const dayW = slot * (24 / bh), narrow = plot < 460, every = Math.max(1, Math.ceil((narrow ? 56 : 48) / dayW));
        let nth = 0;
        for (let t = midnight(start + D); t < start + n * step; t = midnight(t + D + 2 * H)) {
          const cx = xAt(t);
          if (cx < padL + 14 || cx > W - (narrow ? 58 : 50) || nth++ % every) continue;
          const p = il(t);
          svgEl("line", { x1: cx, x2: cx, y1: base, y2: base + 4, class: "tick-line", "shape-rendering": "crispEdges" }, svg);
          svgEl("text", { x: cx, y: base + 16, "text-anchor": "middle", class: "tick-time" }, svg).textContent = p.wd;
          svgEl("text", { x: cx, y: base + 30, "text-anchor": "middle" }, svg).textContent = `${p.d} ${p.mon}`;
        }
        const asOf = ms(agents.as_of);
        svgEl("text", { x: W, y: base + 16, "text-anchor": "end", class: "tick-time" }, svg).textContent = "Now";
        svgEl("text", { x: W, y: base + 30, "text-anchor": "end" }, svg).textContent = Number.isFinite(asOf) ? hm(asOf) : "";
        const hit = svgEl("rect", { x: padL, y: 0, width: plot, height: base, fill: "transparent" }, svg);
        // The keyboard ring wraps the plot only, clear of the scale on its left (as on Routing).
        svgEl("rect", { class: "focus-ring", x: padL - 4, y: 1, width: plot + 4, height: base + 2, rx: 6 }, svg);
        show = (i, px = padL + (i + 0.5) * slot) => {
          const t = agentBarStart(start, i, bh);
          const when = i === n - 1 ? (bh === 1 ? "This hour so far" : `${dayHm(t)} to now`) : bh === 1 ? dayHm(t) : `${dayHm(t)} to ${hm(agentBarStart(start, i + 1, bh))}`;
          tip.textContent = `${when} · ${plural(mac.hours[i], "agent")}`;
          band.setAttribute("x", padL + i * slot); band.setAttribute("opacity", 1);
          tip.style.left = (px + 12 + tip.offsetWidth > W ? px - 12 - tip.offsetWidth : px + 12) + "px";
          tip.style.top = "0px";
          tip.classList.add("on");
        };
        hide = () => { tip.classList.remove("on"); band.setAttribute("opacity", 0); };
        hit.addEventListener("pointermove", (e) => {
          const px = e.clientX - svg.getBoundingClientRect().left;
          show(Math.max(0, Math.min(n - 1, Math.floor((px - padL) / slot))), px);
        });
        hit.addEventListener("pointerleave", () => { if (document.activeElement === svg && key !== null) show(key); else hide(); });
        if (document.activeElement === svg && key !== null) show(key);
      };
      ui.charts.push({ redraw: draw });
      if (had?.mac === mac.name) svg.focus({ preventScroll: true }); // the redraw that follows shows the kept hour
    }
  }

  // ---------- designed section: spend by project ----------
  const SPECIAL = SPEND_SPECIAL;
  const tokens = tokenWords;
  function renderSpend(spend, now) {
    rowsWired?.abort(); // the live hub's rows, an empty span and a failed read have no readouts
    if (spend && spend.source === "apps") return renderSpendApps(spend);
    const host = $("spend-rows"), panel = $("spend");
    host.replaceChildren();
    $("spend-strip").replaceChildren();
    if (!spend || spend.error) {
      $("spend-read").textContent = "";
      host.innerHTML = `<p class="empty">Spend did not load. Refresh to try again.</p>`;
      return;
    }
    panel.classList.toggle("stale", spend.stale);
    $("spend-read").className = "read" + (spend.stale ? " stale" : "");
    $("spend-read").innerHTML = spend.stale ? ICON.clock + esc(spend.words) : "read " + esc(hm(now));
    const spanId = spend.span || "week";
    $("spend-sub").textContent = spendHeading(spanId, spend.total, now, tokens);
    if (!spend.rows.length) { host.innerHTML = `<p class="empty">${spendEmpty(spanId)}</p>`; return; }
    const list = spend.rows.slice().sort((a, b) => (SPECIAL[a.project] ? 1 : 0) - (SPECIAL[b.project] ? 1 : 0) || b.tokens - a.tokens);
    const max = Math.max(...list.map((r) => r.tokens), 1);
    const { FAMILIES, tokenSegments, tokenDetails, tokenBar } = root.ModelFamilies;
    const rows = list.map(row => ({ row, segments: tokenSegments(row) }));
    const present = new Map(rows.flatMap(({ segments }) => segments.map(({ key, name }) => [key, name])));
    // The bars read left to right from Opus, so the legend names the blocks in that order (dataviz: legend = block order).
    const legend = [...FAMILIES].filter(({ key }) => present.has(key))
      .map(({ key }) => `<span><i class="sw ${key}"></i>${present.get(key)}</span>`).join("");
    host.innerHTML = (legend ? `<div class="spend-legend">${legend}</div>` : "") +
      `<div class="spend-head"><span>Project</span><span></span><span>Tokens</span><span>Requests</span></div>` +
      rows.map(({ row: r, segments }) => {
        const details = [`${tokens(r.tokens)} tokens`, tokenDetails(segments, tokens), `${r.requests} requests`].filter(Boolean).join(", ");
        return `<div class="row" title="${esc(r.project)}: ${esc(details)}">
          <span class="p${SPECIAL[r.project] ? " other" : ""}">${esc(SPECIAL[r.project] || r.project)}</span>
          <span class="track" aria-hidden="true">${tokenBar(segments, max)}</span>
          <span class="v">${esc(tokens(r.tokens))}</span><span class="q">${r.requests.toLocaleString("en")}</span></div>`;
      }).join("") +
      (spanId === "30d" ? `<p class="spend-note">Folders are kept 30 days, so the oldest requests here can show as No folder recorded.</p>` : "") +
      `<p class="spend-note">The live hub reaches back 30 days. Daily history reaches back to the first recorded day, for every app.</p>`;
    for (const segment of host.querySelectorAll("[data-w]")) segment.style.width = segment.dataset.w + "%";
  }

  /** The strip read by pointer or keyboard, as every other chart: ←/→ (Home/End) step a cursor across the columns, the
   * pointer follows the column under it, and one line by the column says its period, both cuts and its tokens. */
  // ---------- immediate readouts (no native title delay): bar parts, project parts and legend entries ----------
  // One readout at a time: opening one closes whichever was open (a tapped bar's readout stays until then).
  let closeReadout = null;
  let outsideWatched = false;
  // The project rows' handlers on #spend-rows, as one AbortController per drawing: the element outlives its rows.
  let rowsWired = null;
  const takeReadout = (close) => {
    if (closeReadout && closeReadout !== close) closeReadout();
    closeReadout = close;
    if (outsideWatched) return;
    // A tap or click anywhere else closes it too (one listener for the page, added with the first readout).
    outsideWatched = true;
    document.addEventListener("pointerdown", (e) => {
      if (closeReadout && !e.target.closest?.("#spend-strip .strip, #spend-rows .row.apps, .spend-totals .tot, .tip.on")) { closeReadout(); closeReadout = null; }
    });
  };
  /** A readout's markup: the dates, then what (with its swatch) and how much, a step count, the full list, any note. */
  function readoutHTML(r, cls) {
    return `<span class="r-when">${esc(r.when)}</span>` +
      (r.what ? `<span class="r-what"><i class="sw ${cls(r.key)}" aria-hidden="true"></i><b>${esc(r.what)}</b></span>` : "") +
      (r.n ? `<span class="r-n">${esc(r.n)}</span>` : "") +
      (r.list ? `<span class="r-list">${r.list.map((x) => `<span class="r-row"><i class="sw ${cls(x.key)}" aria-hidden="true"></i>` +
        `<span class="r-k">${esc(x.name)}</span><span class="r-v">${esc(x.v)}</span></span>`).join("")}</span>` : "") +
      (r.step ? `<span class="r-step">${esc(r.step)}</span>` : "") + (r.note ? `<span class="r-note">${esc(r.note)}</span>` : "");
  }
  /**
   * Places `tip` (absolutely positioned in `box`) by the anchor rect `a`: centred on it across, inside both the box and the
   * viewport; on the `prefer`red side of it when that side has room, else on the roomier side, never over the anchor. A
   * readout taller than either side's room gets that room as its height, so it never runs off the screen.
   */
  function placeTip(tip, box, a, prefer) {
    tip.style.maxHeight = "";
    const b = box.getBoundingClientRect(), w = tip.offsetWidth, edge = 4, gap = 6;
    const vw = document.documentElement.clientWidth || innerWidth, vh = innerHeight;
    const lo = Math.max(0, edge - b.left), hi = Math.min(b.width, vw - edge - b.left) - w;
    tip.style.left = Math.max(lo, Math.min(hi, a.left - b.left + a.width / 2 - w / 2)) + "px";
    let h = tip.offsetHeight;
    const room = { above: a.top - gap - edge, below: vh - a.bottom - gap - edge };
    const other = prefer === "above" ? "below" : "above";
    const side = room[prefer] >= h || room[prefer] >= room[other] ? prefer : other;
    // Too tall for either side: the readout is pinned. It takes the room it has, keeps the exact count, share and date
    // in a header that stays in view at any scroll, scrolls the rest (wheel, finger, or keys once Tab reaches it), and
    // says there is more; the chart under it does not move.
    tip.classList.remove("pinned");
    tip.removeAttribute("tabindex");
    if (h > room[side]) {
      tip.classList.add("pinned");
      tip.tabIndex = 0;
      if (!tip.querySelector(":scope > .r-head")) {
        const head = document.createElement("span");
        head.className = "r-head";
        head.append(...[tip.querySelector(":scope > .r-n"), tip.querySelector(":scope > .r-when")].filter(Boolean));
        tip.prepend(head);
      }
      if (!tip.querySelector(":scope > .r-more"))
        tip.insertAdjacentHTML("beforeend", `<span class="r-more">More below. Scroll here, or press Tab to reach it.</span>`);
      tip.style.maxHeight = Math.max(72, Math.min(room[side], innerHeight - 2 * edge)) + "px";
      tip.scrollTop = 0;
      h = tip.offsetHeight;
    }
    tip.style.bottom = "auto";
    tip.style.top = (side === "above" ? a.top - gap - h : a.bottom + gap) - b.top + "px";
  }
  /**
   * Wires a readout to the element it reads (`ownerOf()`): a pinned readout is the next Tab stop after it (Shift+Tab or
   * Escape go back), and moving the pointer or focus between the two keeps it open. Nothing is ever focused unasked.
   */
  function linkTip(tip, ownerOf, hide) {
    const inTip = (n) => !!n && tip.contains(n);
    const pinned = () => tip.classList.contains("on") && tip.classList.contains("pinned");
    tip.addEventListener("keydown", (e) => {
      const owner = ownerOf();
      if (!owner) return;
      if (e.key === "Escape" || (e.key === "Tab" && e.shiftKey)) { e.preventDefault(); owner.focus({ preventScroll: true }); return; }
      if (e.key !== "Tab") return;
      // Tab goes on from the owner, as it would have without the readout in between.
      const stops = [...document.querySelectorAll('a[href], button:not([disabled]), input, select, [tabindex="0"]')].filter((x) => x !== tip && x.offsetParent);
      const next = stops[stops.indexOf(owner) + 1];
      if (next) { e.preventDefault(); next.focus(); }
    });
    tip.addEventListener("blur", (e) => { if (e.relatedTarget !== ownerOf() && !inTip(e.relatedTarget)) hide(); });
    tip.addEventListener("pointerleave", (e) => {
      if (e.pointerType === "touch") return;
      const owner = ownerOf();
      if (owner && (owner.contains(e.relatedTarget) || document.activeElement === owner || inTip(document.activeElement))) return;
      hide();
    });
    return {
      inTip,
      /** Call from the owner's keydown: Tab moves into a pinned readout. */
      tabInto(e) { if (e.key === "Tab" && !e.shiftKey && pinned()) { e.preventDefault(); tip.focus({ preventScroll: true }); return true; } return false; },
    };
  }
  /**
   * The strip's readouts. A pointer reads the part under it at once (the whole bar off its parts); a tap reads it, and each
   * further tap on the same bar steps to its next part, tiny ones included, then back to the whole bar. The keyboard keeps
   * Left/Right (and Home/End) for bars and adds Up/Down for each bar's parts, Escape back to the whole bar. Tiny parts are
   * never grown to be hit: their readout says they are too small to draw.
   */
  function inspectStrip(host, model, s, all, cls) {
    const plot = host.querySelector(".strip"), tip = host.querySelector(".strip-tip"), cols = [...plot.querySelectorAll(".col")];
    if (!cols.length) return;
    const n = cols.length, start = Math.max(0, model.cols.findLastIndex((c) => !c.future));
    let key = null, at = null;
    const show = (i, k) => {
      takeReadout(hide);
      at = { i, k };
      cols.forEach((c, j) => c.classList.toggle("on", j === i));
      for (const seg of plot.querySelectorAll(".stack i.on")) seg.classList.remove("on");
      const seg = k === null ? null : cols[i].querySelector(`.stack i[data-k="${k}"]`);
      if (seg) seg.classList.add("on");
      plot.classList.toggle("picking", k !== null);
      tip.innerHTML = readoutHTML(barReadout(s, model, i, k, all[i]), cls);
      tip.classList.add("on");
      // Across: the bar read. Up and down: the whole plot, so the readout never covers any bar.
      const plotBox = host.querySelector(".strip-plot"), p = plotBox.getBoundingClientRect(), c = cols[i].getBoundingClientRect();
      placeTip(tip, plotBox, { left: c.left, width: c.width, top: p.top, bottom: p.bottom }, "above");
    };
    const hide = () => { at = null; cols.forEach((c) => c.classList.remove("on")); plot.classList.remove("picking");
      for (const seg of plot.querySelectorAll(".stack i.on")) seg.classList.remove("on"); tip.classList.remove("on"); };
    const hit = (e) => { const c = e.target.closest?.(".col"), seg = e.target.closest?.(".stack i[data-k]");
      return c ? { i: cols.indexOf(c), k: seg ? Number(seg.dataset.k) : null } : null; };
    const link = linkTip(tip, () => plot, () => hide());
    plot.addEventListener("focus", () => { key ??= { i: start, k: null }; if (!at || at.i !== key.i || at.k !== key.k || !tip.classList.contains("on")) show(key.i, key.k); });
    plot.addEventListener("blur", (e) => { if (!link.inTip(e.relatedTarget)) hide(); });
    plot.addEventListener("keydown", (e) => {
      if (link.tabInto(e)) return;
      const cur = key ?? { i: start, k: null }, parts = all[cur.i].length;
      const to = { ArrowLeft: { i: cur.i - 1, k: null }, ArrowRight: { i: cur.i + 1, k: null }, Home: { i: 0, k: null }, End: { i: n - 1, k: null },
        ArrowUp: { i: cur.i, k: parts ? Math.min(parts - 1, cur.k === null ? 0 : cur.k + 1) : null },
        ArrowDown: { i: cur.i, k: cur.k ? cur.k - 1 : null }, Escape: { i: cur.i, k: null } }[e.key];
      if (!to) return;
      e.preventDefault();
      key = { i: Math.max(0, Math.min(n - 1, to.i)), k: to.k };
      show(key.i, key.k);
    });
    plot.addEventListener("pointermove", (e) => {
      if (e.pointerType === "touch") return; // a finger reads on tap, below
      const h = hit(e);
      if (h && (!at || at.i !== h.i || at.k !== h.k)) show(h.i, h.k);
    });
    plot.addEventListener("pointerdown", (e) => {
      if (e.pointerType !== "touch") return;
      const h = hit(e);
      if (!h) return;
      const parts = all[h.i].length;
      const k = at && at.i === h.i && parts ? (at.k === null ? 0 : at.k + 1 < parts ? at.k + 1 : null) : h.k;
      key = { i: h.i, k };
      show(h.i, k);
    });
    plot.addEventListener("pointerleave", (e) => {
      if (e.pointerType === "touch" || link.inTip(e.relatedTarget)) return; // a tapped readout stays until the next tap
      if (document.activeElement === plot && key !== null) show(key.i, key.k); else hide();
    });
  }
  /**
   * Project bars: the same readouts, over the span's fixed dates. The whole row height reads the part under the pointer's
   * x, so a 6 px bar is easy to hit; a tap steps through the project's parts; a focused bar steps them with Left/Right.
   */
  function inspectRows(host, s, rows, parts, cls, groupName) {
    rowsWired?.abort();
    rowsWired = new AbortController();
    const { signal } = rowsWired;
    const tip = host.querySelector(".rows-tip"), when = spanWords(s);
    const read = (r, k) => {
      const row = rows[r], name = SPECIAL[row.project] || row.project, x = k === null ? null : parts[r][k];
      if (!x) return { when, what: null, n: `${name}: ${Math.round(row.tokens).toLocaleString("en")} tokens in all`,
        list: parts[r].map((y) => ({ key: y.key, name: y.name, v: tokenWords(y.count) })) };
      const drawn = !!host.querySelector(`.track[data-r="${r}"] i[data-k="${k}"]`);
      return { when, what: x.name, key: x.key, n: `${name}: ${shareWords(x.count, row.tokens, "its tokens")}`,
        step: `${k + 1} of ${parts[r].length}${drawn ? "" : ", too small to draw at this scale"}` };
    };
    let at = null;
    const show = (r, k) => {
      takeReadout(hide);
      at = { r, k };
      for (const on of host.querySelectorAll(".track i.on, .row.apps.on")) on.classList.remove("on");
      const track = host.querySelector(`.track[data-r="${r}"]`), seg = k === null ? null : track.querySelector(`i[data-k="${k}"]`);
      track.closest(".row").classList.add("on");
      if (seg) seg.classList.add("on");
      tip.innerHTML = readoutHTML(read(r, k), cls);
      tip.classList.add("on");
      placeTip(tip, host, (seg || track).getBoundingClientRect(), "below");
    };
    const hide = () => { at = null; for (const on of host.querySelectorAll(".track i.on, .row.apps.on")) on.classList.remove("on"); tip.classList.remove("on"); };
    // The part under x: the nearest drawn part across the bar, so the pointer need not land on the 6 px bar itself.
    const hit = (e) => {
      const row = e.target.closest?.(".row.apps:not(.more)"), track = row && row.querySelector(".track");
      if (!track) return null;
      const segs = [...track.querySelectorAll("i[data-k]")], r = Number(track.dataset.r);
      const seg = segs.find((x) => { const b = x.getBoundingClientRect(); return e.clientX >= b.left - 1 && e.clientX <= b.right + 1; });
      return { r, k: seg ? Number(seg.dataset.k) : null };
    };
    const link = linkTip(tip, () => at ? host.querySelector(`.track[data-r="${at.r}"]`) : null, () => hide());
    host.addEventListener("pointermove", (e) => {
      if (e.pointerType === "touch" || link.inTip(e.target)) return;
      const h = hit(e);
      if (!h) { if (at && !host.contains(document.activeElement)) hide(); return; }
      if (!at || at.r !== h.r || at.k !== h.k) show(h.r, h.k);
    }, { signal });
    host.addEventListener("pointerleave", (e) => { if (e.pointerType !== "touch") hide(); }, { signal });
    host.addEventListener("pointerdown", (e) => {
      if (e.pointerType !== "touch" || link.inTip(e.target)) return;
      const h = hit(e);
      if (!h) { hide(); return; }
      const count = parts[h.r].length;
      show(h.r, at && at.r === h.r && count ? (at.k === null ? 0 : at.k + 1 < count ? at.k + 1 : null) : h.k);
    }, { signal });
    for (const track of host.querySelectorAll(".track[data-r]")) {
      const r = Number(track.dataset.r);
      // The same tap that picks a part also focuses the bar: keep the part it picked. Plain keyboard entry reads the bar.
      track.addEventListener("focus", () => { if (!at || at.r !== r) show(r, null); });
      track.addEventListener("blur", (e) => { if (!link.inTip(e.relatedTarget)) hide(); });
      track.addEventListener("keydown", (e) => {
        if (link.tabInto(e)) return;
        const count = parts[r].length, k = at && at.r === r ? at.k : null;
        const to = { ArrowRight: k === null ? 0 : Math.min(count - 1, k + 1), ArrowLeft: k ? k - 1 : null, Home: 0, End: count - 1, Escape: null }[e.key];
        if (to === undefined) return;
        e.preventDefault();
        show(r, count ? to : null);
      });
    }
  }
  /** Legend entries read at once on hover, focus or tap, with the span's dates as their fixed scope. */
  function inspectLegend(host, s, items, cls, groupName) {
    const tip = host.querySelector(".legend-tip"), box = host.querySelector(".spend-totals"), when = spanWords(s);
    const show = (el) => {
      takeReadout(hide);
      const g = items[Number(el.dataset.legend)];
      tip.innerHTML = readoutHTML({ when, what: g.name, key: g.key, n: shareWords(g.tokens, s.total.tokens, "the span's tokens"),
        step: `${usd(g.cost)} at API prices${g.unpriced_tokens ? `, ${Math.round(g.unpriced_tokens).toLocaleString("en")} tokens with no list price` : ""}`,
        note: g.note }, (k) => g.sw ?? cls(k));
      tip.classList.add("on");
      placeTip(tip, box, el.getBoundingClientRect(), "below");
    };
    let owner = null;
    const hide = () => tip.classList.remove("on");
    const link = linkTip(tip, () => owner, hide);
    for (const el of box.querySelectorAll(".tot[data-legend]")) {
      const open = () => { owner = el; show(el); };
      el.addEventListener("pointerenter", open);
      el.addEventListener("pointerleave", (e) => { if (e.pointerType !== "touch" && document.activeElement !== el && !link.inTip(e.relatedTarget)) hide(); });
      el.addEventListener("focus", () => { if (owner !== el || !tip.classList.contains("on")) open(); });
      el.addEventListener("blur", (e) => { if (!link.inTip(e.relatedTarget)) hide(); });
      el.addEventListener("keydown", (e) => link.tabInto(e));
    }
  }

  /** Daily history: totals that double as the legend, a time strip, then one
   * row per project with its tokens split the same way and their cost at API prices. */
  function renderSpendApps(s) {
    const host = $("spend-rows"), strip = $("spend-strip"), panel = $("spend");
    host.replaceChildren(); strip.replaceChildren();
    if (s.error) {
      $("spend-read").textContent = "";
      $("spend-sub").textContent = "Every app.";
      host.innerHTML = `<p class="empty">Spend did not load. Refresh to try again.</p>`;
      return;
    }
    panel.classList.toggle("stale", s.stale);
    $("spend-read").className = "read" + (s.stale ? " stale" : "");
    $("spend-read").innerHTML = (s.stale ? ICON.clock : "") + esc(s.words);
    $("spend-sub").textContent = spendAppsHeading(s, tokens, usd);
    if (!s.rows.length) {
      host.innerHTML = `<p class="empty">${{ week: "No usage recorded yet this week.", lastweek: "No usage recorded last week.",
        "30d": "No usage recorded in the last 30 days.", "90d": "No usage recorded in the last 90 days." }[s.span] || "No usage recorded yet."}</p>`;
      return;
    }
    const byAgent = ui.by === "agent", byModel = ui.by === "model";
    const { key, caption: grouping, totals: groupName } = SPEND_BY[ui.by];
    const order = s[key];
    const modelCls = byModel ? modelClasses(order) : null;
    const cls = (k) => byAgent ? "a-" + k : byModel ? modelCls(k) : "l-" + k;
    // A sliver under 0.25% of the widest bar draws as a 2 px dot beside a 2 px gap: noise, not data. It stays in the
    // tooltip; a row's biggest part always draws, so a small project still shows its main group.
    const part = ({ key: k, count }, max, top, j) => count !== top && 100 * count / max < 0.25 ? ""
      : `<i class="${cls(k)}" data-k="${j}" data-w="${(100 * count / max).toFixed(2)}"></i>`;
    // Totals double as the legend. On a phone small models still fold into one "N more" entry, which opens them.
    const minor = (g) => g.tokens < 0.01 * s.total.tokens;
    const folded = byModel ? order.filter(minor) : [];
    // Reuse the inline provider marks above (T3 Code MIT paths and BrainBar's Antigravity mark).
    const mark = (k) => byAgent ? `<span class="tot-mark ${cls(k)}">${markSvg(k)}</span>`
      : `<i class="sw ${cls(k)}" aria-hidden="true"></i>`;
    // Each entry reads at once (hover, focus or tap), with exact tokens over the span's own dates; no native title.
    const coverageOf = (k) => byAgent ? coverageWords(s, [k]) : "";
    const items = order.map((g) => ({ ...g, note: coverageOf(g.key) }));
    const tot = (g, j, extra = "") => `<div class="tot${extra}" role="listitem" tabindex="0" data-legend="${j}">` +
      `${mark(g.key)}<span class="n">${esc(g.name)}</span><span class="t">${esc(tokens(g.tokens))}</span>` +
      `<span class="c">${esc(usd(g.cost))}</span></div>`;
    const moreTot = folded.length > 1 ? `<button type="button" class="tot fold" id="spend-legend-more" aria-expanded="false">` +
      `<i class="sw more" aria-hidden="true"></i><span class="n">${folded.length} more models</span>` +
      `<span class="t">${esc(tokens(folded.reduce((n, g) => n + g.tokens, 0)))}</span>` +
      `<span class="c">${esc(usd(folded.some((g) => g.cost !== null) ? folded.reduce((n, g) => n + (g.cost || 0), 0) : null))}</span></button>` : "";
    const totals = `<div class="spend-totals" role="list" aria-label="Tokens and cost per ${groupName}">` +
      items.map((g, j) => tot(g, j, folded.length > 1 && minor(g) ? " minor" : "")).join("") + moreTot +
      `<div class="tip legend-tip" role="status"></div></div>`;
    // One column per day, week or month, using the same groups as the totals and projects.
    const model = stripModel(s, order, key);
    const all = s.periods.map((p) => splitParts(p[key], order)); // every part of each bar, tiny ones too
    const per = s.bucket === "day" ? "day" : s.bucket === "week" ? "week" : "month";
    const last = model.cols.length - 1;
    const cols = model.cols.map((c, i) => {
      const when = s.bucket === "month" ? stripLabel(c.start, "month") + " " + c.start.slice(0, 4) : (s.bucket === "week" ? "Week of " : "") + dayOf(c.start);
      // Both cuts can hold at once (a month the records start inside, still filling): the words keep both.
      const status = [c.clipped ? ` from ${dayOf(c.from)}` : "", c.in_progress ? (c.clipped ? ", so far" : " so far") : ""].join("");
      const tip = c.pre ? `${when}: before the records start (${dayOf(s.first_day)})` : c.future ? `${when}: still to come`
        : c.tokens ? `${when}${status}: ${tokens(c.tokens)} tokens. ` + splitParts(s.periods[i][key], order).map((x) => `${x.name} ${tokens(x.count)}`).join(", ")
          : `${when}${status}: no usage recorded`;
      // On a phone every other bottom label hides, counted from the newest so the newest always shows.
      const alt = (last - i) % 2 === 1 ? " alt" : "";
      // D2's dates, on two lines: the day and its date; a week's start; a month and, at the first and each January, its year.
      // The bar still filling says "so far" under its name; a past span therefore never ends on a "so far" it is not.
      const p = il(Date.parse(c.start + "T12:00:00Z"));
      const second = c.in_progress ? "so far" : s.bucket === "day" ? `${p.d} ${p.mon.slice(0, 3)}`
        : s.bucket === "month" && (i === 0 || c.start.slice(5, 7) === "01") ? c.start.slice(0, 4) : "";
      const state = [c.in_progress && "so-far", c.clipped && "clipped", c.pre && "pre", c.future && "future", c.peak && "peak",
        c.uncovered.length && c.tokens && "uncovered"].filter(Boolean).join(" ");
      return `<div class="col${state ? " " + state : ""}" data-tip="${esc(tip)}"><div class="col-bars">` +
        (c.top ? `<span class="col-total${c.peak ? "" : " minor"}">${esc(c.top)}</span>` : "") +
        `<div class="stack" data-px="${c.px}">` +
        c.parts.map((x) => `<i class="${cls(x.key)}${x.thin ? " thin" : ""}" data-k="${all[i].findIndex((y) => y.key === x.key)}" data-g="${x.count}"></i>`).join("") +
        `</div></div><span class="col-lab${alt}">${esc(stripLabel(c.start, s.bucket))}<small>${second ? esc(second) : "&nbsp;"}</small></span></div>`;
    }).join("");
    const caption = stripCaption(s, model, grouping);
    const note = byAgent && s.unattributed_t3_tokens
      ? `${tokens(s.unattributed_t3_tokens)} T3 tokens had no recorded agent and are counted under Other.`
      : ui.by === "location" ? locationNote(order) : "";
    const peak = stripPeak(s, model);
    // The left scale says what a height means: tokens against the peak, or a share of each column (never tokens there).
    const what = model.mode === "share" ? `Each ${per}'s tokens as shares, split ${grouping}` : `Tokens per ${per}, split ${grouping}`;
    const axis = `<div class="strip-axis ${model.mode}" aria-hidden="true">${model.axis.map((v, k) => `<span class="y${k}">${esc(v)}</span>`).join("")}</div>`;
    strip.innerHTML = totals + (peak ? `<div class="strip-head"><span class="peak-pill">Peak <b>${esc(peak.value)}</b> ${esc(peak.when)}</span></div>` : "") +
      `<div class="strip-plot">${axis}<div class="strip ${model.mode}${s.periods.length > 8 ? " dense" : ""}" role="img" tabindex="0" aria-label="${esc(what)}. ${esc(caption)} Left and right read each bar; up and down read its parts.">${cols}</div><div class="tip strip-tip" role="status"></div></div>` +
      `<p class="strip-cap">${esc(caption)}</p>` + (note ? `<p class="spend-note split-note">${note}</p>` : "");
    inspectStrip(strip, model, s, all, cls);
    inspectLegend(strip, s, items, cls, groupName);
    const legendMore = $("spend-legend-more");
    if (legendMore) legendMore.addEventListener("click", () => {
      const open = legendMore.getAttribute("aria-expanded") !== "true";
      legendMore.setAttribute("aria-expanded", String(open));
      strip.querySelector(".spend-totals").classList.toggle("open", open);
      legendMore.querySelector(".n").textContent = open ? "Fewer models" : `${folded.length} more models`;
    });
    // Projects: the ones with 1% of the span or more, biggest first, then the two bucket rows; the rest fold into one row.
    const max = Math.max(...s.rows.map((r) => r.tokens), 1);
    const { shown, rest } = foldProjects(s.rows, s.total.tokens, ui.spendExpanded);
    const anyStar = shown.some(starred); // only rows on screen; expanding re-renders
    const rowParts = shown.map((r) => splitParts(r[key], order));
    const row = (r, j) => {
      const parts = rowParts[j];
      const details = [`${tokens(r.tokens)} tokens`, parts.map((x) => `${tokens(x.count)} on ${x.name}`).join(", "),
        `${usd(r.cost)} at API prices`, r.unpriced_tokens ? `${tokens(r.unpriced_tokens)} tokens with no list price` : ""].filter(Boolean).join(", ");
      const mark = starred(r) ? `<span class="star" aria-hidden="true">*</span>` : "";
      // The bar is the row's one stop for the keyboard: Left/Right read its parts, and its label says them all.
      return `<div class="row apps">
        <span class="p${SPECIAL[r.project] ? " other" : ""}">${esc(SPECIAL[r.project] || r.project)}</span>
        <span class="track" data-r="${j}" tabindex="0" role="img" aria-label="${esc(SPECIAL[r.project] || r.project)}: ${esc(details)}">${parts.map((x, k) => part(x, max, Math.max(...parts.map((y) => y.count)), k)).join("")}</span>
        <span class="v">${esc(tokens(r.tokens))}</span><span class="q">${esc(usd(r.cost))}${mark}</span></div>`;
    };
    const restTokens = rest.reduce((n, r) => n + r.tokens, 0);
    const restCost = rest.some((r) => r.cost !== null) ? rest.reduce((n, r) => n + (r.cost || 0), 0) : null; // all unpriced: "—", as when expanded
    const chevron = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>';
    const restRow = rest.length ? `<button type="button" class="row apps more" id="spend-more" aria-expanded="false">
        <span class="p other"><span class="wide-only">Show ${rest.length} smaller ${rest.length === 1 ? "project" : "projects"}</span><span class="phone-only">${rest.length} more ${rest.length === 1 ? "project" : "projects"}</span>${chevron}</span><span class="track" aria-hidden="true"></span>
        <span class="v">${esc(tokens(restTokens))}</span><span class="q">${esc(usd(restCost))}</span></button>`
      : ui.spendExpanded && foldProjects(s.rows, s.total.tokens).rest.length
        ? `<button type="button" class="row apps more less" id="spend-more" aria-expanded="true"><span class="p other">Show fewer${chevron}</span></button>` : "";
    const unpricedTotal = s.total.unpriced_tokens;
    const share = s.total.tokens ? 100 * unpricedTotal / s.total.tokens : 0;
    const pct = share < 0.1 ? "under 0.1%" : share.toFixed(1) + "%";
    const modelName = (m) => m === "(no model recorded)" ? "no model id" : m;
    const named = s.unpriced.slice(0, 4).map((u) => `${modelName(u.model)} ${tokens(u.tokens)}`).join("; ") + (s.unpriced.length > 4 ? `; ${s.unpriced.length - 4} more` : "");
    const checked = [...new Set(s.prices.map((p) => p.checked))].map(dayOf).join(" and ");
    const notes = [
      `Cost at API prices: what these tokens would cost at ` +
        s.prices.map((p) => `<a href="${esc(p.url)}" rel="noreferrer">${esc(p.vendor)}</a>`).join(" and ") +
        `'s list prices (checked ${esc(checked)}). The subscriptions are flat-rate, so this is a floor, not a bill.`,
      unpricedTotal ? `${tokens(unpricedTotal)} tokens (${pct}) have no list price, so they count in Tokens but not in Cost: ${esc(named)}.` : "",
      anyStar ? `* 1% or more of this project's tokens have no list price; its cost covers the rest.` : "",
      `Daily totals from both Macs' session files, by Israel day${s.span === "all" && s.first_day ? `, from ${esc(dayOf(s.first_day))}, the oldest file still on either Mac` : ""}.`,
    ].filter(Boolean);
    host.innerHTML = `<div class="spend-head apps"><span>Project</span><span></span><span>Tokens</span><span><span class="wide-only">Cost at API prices</span><span class="phone-only">API cost</span></span></div>` +
      shown.map(row).join("") + restRow + notes.map((n) => `<p class="spend-note">${n}</p>`).join("") + `<div class="tip rows-tip" role="status"></div>`;
    for (const segment of host.querySelectorAll("[data-w]")) segment.style.width = segment.dataset.w + "%";
    for (const stack of strip.querySelectorAll("[data-px]")) stack.style.height = stack.dataset.px + "px";
    for (const seg of strip.querySelectorAll("[data-g]")) seg.style.flexGrow = seg.dataset.g;
    // A hatched part narrower than 4 px would read as dashes, which mean "no readings" here: draw it solid.
    for (const seg of host.querySelectorAll(".track i")) if (seg.getBoundingClientRect().width < 4) seg.classList.add("thin");
    inspectRows(host, s, shown, rowParts, cls, groupName);
    const more = $("spend-more");
    if (more) more.addEventListener("click", () => { ui.spendExpanded = !ui.spendExpanded; renderSpendApps(s); });
  }

  // ---------- load and render ----------
  // A request that has not answered in this long counts as failed, so the loading gate always reopens.
  const DEADLINE_MS = 20e3;
  const getJSON = (path, refresh, signal, fetchFn = fetch) => timedJSON(fetchFn, path, DEADLINE_MS, refresh, signal);
  /** Past the browser's HTTP cache, so a read never queues behind an earlier request for the same address. */
  const uncached = (path, init) => fetch(path, { ...init, cache: "no-store" });
  async function loadVendors(refresh, signal, fetchFn) {
    try {
      const v = await getJSON("/api/vendors", refresh, signal, fetchFn);
      if (v.ok && !v.body?.error) return { ...v, body: { hand_reading: null, agy_quota: null, ...v.body } };
      if (!v.ok && v.status !== 404) return null;
      // A missing transfer can still have this Mac's own readings (by hand, and agy's). Try the legacy live source first.
      const hand_reading = v.body?.hand_reading ?? null, agy_quota = v.body?.agy_quota ?? null;
      const t = await getJSON("/api/tools", refresh, signal, fetchFn).catch(() => null);
      if (!t?.ok) return v.ok ? { ...v, body: { ...v.body, hand_reading, agy_quota } } : null;
      const failed = ["asleep", "error", "missing"].includes(t.body?.m4?.state);
      return { ...t, stale: failed ? "refresh-failed" : t.stale,
        body: { ...vendorsFromTools(t.body, Date.now()), hand_reading, agy_quota } };
    } catch { return null; }
  }
  /** Claude's lab at the overview's as_of; every other provider at one display time, which its table cells share
   * (`at`), so a card and its cells never disagree about a reset. */
  function labsFor(rng, shown = Date.now()) {
    return [ui.data ? claudeLab(ui.data, rng, paceWords()) : { id: "claude", name: "Claude", count: 0, error: ui.failure ? "Claude's readings did not load. Refresh to try again." : "Reading…" },
      ...LABS.slice(1).map(([id, name]) => ({ ...vendorLab(id, name, ui.vendors, {...rng, now:shown}, lookbackHours(ui.window)), at: shown }))];
  }
  function renderUsage(data, now) {
    const rng = range(now);
    const labs = labsFor(rng);
    const loaded = (data && Array.isArray(data.accounts) ? data.accounts.filter((a) => a.weekly.pct !== null).length : 0) +
      labs.slice(1).filter(lab => lab.used !== null).length;
    $("top-meta").textContent = `${plural(labs.reduce((n, l) => n + l.count, 0), "account")} · ${loaded} loaded`;
    $("range").textContent = `${dayDate(rng.T0).slice(4)} to ${dayDate(rng.T1 - H).slice(4)}`;
    renderTabs(labs);
    const order = sorted(labs, (l) => sortKeys(l, rng.now));
    $("limits").replaceChildren(...order.map((l) => cardFor(l, rng, data || {})));
  }
  function renderAll() {
    clearIdentities();
    const data = ui.data, now = data ? ms(data.as_of) : Date.now();
    ui.charts = [];
    const banner = $("load-status");
    banner.hidden = !ui.failure;
    banner.innerHTML = ui.failure ? ICON.warn + esc(refreshWords(ui.lastOk, ui.failure.at, ui.failure.what)) : "";
    // Every page's title row: when the numbers on screen were read. A failed refresh marks it with the clock.
    const updated = $("updated");
    if (updated) {
      const at = Number.isFinite(ui.lastOk) ? "Updated " + hm(ui.lastOk) : ui.failure ? "Not read" : "Reading…";
      updated.className = "updated" + (ui.failure ? " stale" : "");
      updated.innerHTML = (ui.failure ? ICON.clock : "") + esc(at);
    }
    // Every re-render (a refresh, an account switch, a sort) gives focus back to the same control's replacement.
    const focused = focusKey();
    if (PAGE === "usage") {
      for (const details of $("limits").querySelectorAll(".chart-gaps")) rememberGapDisclosure(details);
      renderUsage(data, now);
    }
    // Before the first answer there is nothing to draw; a first read that failed says so in its section.
    else if (PAGE === "agents" && (data || ui.failure)) renderAgents(data ? data.agents : null);
    else if (PAGE === "spend" && (data || ui.failure)) renderSpend(data ? data.spend : null, now);
    applyFilter();
    restoreFocus(focused);
  }
  /** What a failed read leaves out of date, in this page's words. */
  const missed = () => PAGE === "agents" ? "agent counts" : PAGE === "spend" ? "spend" : "Claude";
  const spendKey = (source, span) => source + ":" + span;
  /** Every page read and Refresh usage readback takes the next number when it starts (see keepAgy). */
  let readSeq = 0;
  async function readPage(key, refresh, signal) {
    const started = ++readSeq;
    clearIdentities();
    const [source, span] = PAGE === "spend" ? key.split(":") : [null, PAGE === "usage" ? usageSpan(key) : key];
    const path = PAGE === "usage" ? "/api/overview?window=" + span
      : PAGE === "agents" ? "/api/overview?agents=" + span
      : source === "hub" ? "/api/overview?spend=" + span : "/api/spend?span=" + span;
    const [o, vendors] = await Promise.all([getJSON(path, refresh, signal).catch(() => null),
      PAGE === "usage" ? loadVendors(refresh, signal) : null]);
    const body = o?.ok ? o.body : null;
    const data = body && source === "apps" ? { as_of: body.as_of, spend: body } : body;
    return { data, vendors, stale: o?.stale, started };
  }
  function showPage({ data, vendors: v, stale, started }, key, shown) {
    const spend = data?.spend;
    const responseKey = PAGE === "usage" ? data?.pace_span ?? "3h" : PAGE === "agents" ? data?.agents?.span
      : spendKey(spend?.source || "hub", spend?.span);
    const sectionError = PAGE === "agents" ? data?.agents?.error : PAGE === "spend" ? spend?.error : data?.burn?.error;
    const switching = shown !== null && shown !== key;
    const usable = data && responseKey === (PAGE === "usage" ? usageSpan(key) : key) && (!sectionError || (PAGE === "usage" && !switching));
    if (switching && (!usable || stale === "refresh-failed")) return false;
    const what = [];
    if (usable) {
      ui.data = data;
      if (PAGE === "usage") {
        ui.window = responseKey;
        ui.view = usageView(key);
        if (ui.view === "pace") ui.keptLookback = key;
      }
      ui.lastOk = Number.isFinite(ms(data.as_of)) ? ms(data.as_of) : Date.now();
    }
    if (!usable || stale === "refresh-failed") what.push(missed());
    if (PAGE === "usage") {
      // A failed refresh keeps the last response. Each meter still checks its age and reset.
      const gotVendors = v?.body?.vendors && !v.body.error;
      const refresh_failed = !gotVendors || v.stale === "refresh-failed";
      const prior = ui.vendors, snapshot = gotVendors && (!refresh_failed || !ui.vendors?.vendors) ? v.body : ui.vendors;
      const hand = v?.body ?? {};
      ui.vendors = { ...snapshot, ...("hand_reading" in hand ? { hand_reading: hand.hand_reading } : {}), refresh_failed };
      // The agy reading follows the newest response that carried one, page read or Refresh usage readback alike:
      // a page read that left before the card's current reading came cannot put an older file back, or clear it.
      if (snapshot && snapshot === v.body) {
        const order = started ?? ++readSeq;
        ui.vendors.agy_quota = keepAgy(prior && prior.agy_quota, snapshot.agy_quota ?? null, order, ui.agyAt);
        ui.agyAt = Math.max(ui.agyAt, order);
      }
      if (refresh_failed) what.push(VENDOR_IDS.map(([, name]) => name).join(", ").replace(/, ([^,]*)$/, " and $1"));
    }
    ui.failure = what.length ? { at: Date.now(), what } : null;
    renderAll();
    return !!usable;
  }

  // Usage limits: one picker key per thing the cards can show, "usual" or a recent-pace lookback ("24h"). The usual week
  // reads the default 3 h answer for the pace beside it; its rough fallback has its own fixed 24 h basis, said on the card.
  const usageKey = (view, lookback) => view === "usual" ? "usual" : lookback;
  const usageSpan = (key) => key === "usual" ? "3h" : key;
  const usageView = (key) => key === "usual" ? "usual" : "pace";
  /** The pressed prediction and lookback, the address, and the lookback group shown only for the recent pace. */
  function syncUsage(key) {
    const view = usageView(key);
    press("forecast-view", view, "view");
    keepInAddress("forecast", view, "usual");
    ui.lookback = view === "pace" ? key : ui.keptLookback;
    keepInAddress("pace", ui.lookback, "3h");
    press(spanGroup, ui.lookback, "window");
    const group = $("burn-group");
    if (group) group.hidden = view !== "pace";
  }
  const spanGroup = PAGE === "usage" ? "burn-window" : PAGE + "-span";
  const spanFor = (key) => PAGE === "spend" ? key.split(":")[1] : key;
  const picker = root.spanPicker({
    initial: PAGE === "usage" ? usageKey(ui.view, ui.lookback) : PAGE === "agents" ? ui.span : spendKey(ui.source, ui.span),
    label(key) {
      const span = spanFor(key);
      return PAGE === "usage" ? (key === "usual" ? VIEWS.usual.label : lookbackLabel(key) + " pace")
        : PAGE === "agents" ? AGENT_SPANS[span].label
        : SPEND_SPANS[span].label + (key.startsWith("hub:") ? " (live hub)" : " (daily history)");
    },
    sync(key) {
      if (PAGE === "usage") { syncUsage(key); return; }
      if (PAGE === "spend") {
        const [source] = key.split(":");
        if (source !== ui.source) keepInAddress("source", source, "apps");
        ui.source = source;
      }
      const span = spanFor(key);
      if (span !== ui.span) keepInAddress("span", span, pageSpan.fallback);
      ui.span = span;
      syncPageControls();
    },
    focus: (key) => (PAGE === "usage" && key === "usual" ? buttons("forecast-view").find((b) => b.dataset.view === "usual")
      : buttons(spanGroup).find((button) => (button.dataset.value ?? button.dataset.window) === spanFor(key)))?.focus({ preventScroll: true }),
    // Usual week and the 3 h recent pace read the same answer: switching between them draws again without a read.
    reuse: PAGE === "usage" ? (key, shown) => {
      if (!ui.data || usageSpan(key) !== usageSpan(shown)) return false;
      ui.view = usageView(key);
      if (ui.view === "pace") ui.keptLookback = key;
      renderAll();
      return true;
    } : null,
    read: readPage,
    show: showPage,
    feedback: $((PAGE === "usage" ? "burn" : PAGE) + "-feedback"),
    // Usage: one busy region holds every card, so a span change dims them all under one loader.
    targets: (PAGE === "usage" ? ["limits-region"] : PAGE === "agents" ? ["macs"] : ["spend-strip", "spend-rows"]).map($),
    refreshButton: $("refresh-now"),
    // Usage limits shows one delayed loader over its cards (#295), so its pace picker does not spin a second one.
    segment: PAGE === "usage" ? null : (key) => buttons(spanGroup).find((button) => button.dataset.value === spanFor(key)) || null,
  });
  // The loader's pill appears only when a read is still busy after 200 ms, so a quick reply never flashes it. A timer, not
  // a CSS delay: the region dims at once (that is the feedback), the words come only when the wait is noticeable.
  // The pill's words are the picker's own status (the span it is loading, however it was chosen). While the region is
  // busy that status line stays for screen readers only, so the page shows one loader, not two.
  const region = PAGE === "usage" ? $("limits-region") : null;
  if (region) {
    let pill = 0;
    const feedback = $("burn-feedback"), status = feedback && feedback.querySelector("[role=status]");
    const sync = () => {
      const busy = region.getAttribute("aria-busy") === "true";
      if ($("busy-words")) $("busy-words").textContent = (status && status.textContent) || "Loading…";
      if (feedback) feedback.classList.toggle("busy-quiet", busy);
      return busy;
    };
    new MutationObserver(() => {
      clearTimeout(pill);
      if (sync()) pill = setTimeout(() => region.classList.add("veil-on"), 200);
      else region.classList.remove("veil-on");
    }).observe(region, { attributes: true, attributeFilter: ["aria-busy"] });
    if (status) new MutationObserver(sync).observe(status, { childList: true, characterData: true, subtree: true });
  }
  for (const button of buttons(spanGroup)) {
    button.addEventListener("click", () => {
      const span = button.dataset.value ?? button.dataset.window;
      picker.select(PAGE === "spend" ? spendKey(ui.source, span) : span);
    });
  }

  // ---------- controls ----------
  $("refresh-now").addEventListener("click", () => picker.refresh(true));
  if (PAGE === "usage") {
    const pressOnly = (group, b) => { for (const x of document.querySelectorAll(group + " button")) x.setAttribute("aria-pressed", String(x === b)); };
    for (const b of document.querySelectorAll("#show-mode button")) b.addEventListener("click", () => { ui.mode = b.dataset.mode; pressOnly("#show-mode", b); redraw(); });
    $("range-prev").addEventListener("click", () => { ui.offset -= 7; renderAll(); });
    $("range-next").addEventListener("click", () => { ui.offset += 7; renderAll(); });
    $("range-today").addEventListener("click", () => { if (ui.offset) { ui.offset = 0; renderAll(); } });
    $("acct-search").addEventListener("input", (e) => { ui.search = e.target.value; applyFilter(); });
    $("acct-sort").addEventListener("change", (e) => { ui.sort = e.target.value; renderAll(); });
    // The usual week (default) or the recent pace at its lookback: a new read only when the lookback's answer differs.
    for (const b of document.querySelectorAll("#forecast-view button")) b.addEventListener("click", () =>
      picker.select(usageKey(b.dataset.view, ui.lookback)));
  }
  if (pageSpan) {
    // Spend's source is a new read; on the hub, a span it cannot reach becomes its longest.
    for (const b of document.querySelectorAll("#spend-source button")) b.addEventListener("click", () => {
      const source = b.dataset.value;
      picker.select(spendKey(source, source === "hub" ? hubSpan(ui.span) : ui.span));
    });
    // The response carries all three splits, so switching the view needs no read.
    for (const b of document.querySelectorAll("#spend-by button")) b.addEventListener("click", () => {
      if (ui.by === b.dataset.value) return;
      ui.by = b.dataset.value;
      keepInAddress("by", ui.by, "agent");
      syncPageControls();
      renderAll();
    });
    // Each Mac / Both Macs needs no read: the overview carries both.
    for (const b of document.querySelectorAll("#agents-macs button")) b.addEventListener("click", () => {
      if (ui.macs === b.dataset.value) return;
      ui.macs = b.dataset.value;
      keepInAddress("macs", ui.macs, "each");
      syncPageControls();
      renderAll();
    });
  }
  let resizeTimer;
  new ResizeObserver(() => { clearTimeout(resizeTimer); resizeTimer = setTimeout(redraw, 60); }).observe(document.querySelector("main"));
  picker.refresh();
  setInterval(() => { if (!document.hidden) picker.refresh(); }, 60000);
})(globalThis);
