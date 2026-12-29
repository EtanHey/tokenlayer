// Agents per Mac: draws GET /api/agents-page, three cards on one shared time axis: both Macs, the M1, the M4. The server
// does all the counting (src/agents/answer.ts). An unknown number is null and is never drawn or read as 0.
// An answer is read into a checked copy (usable) before anything on the page or in the browser's store changes. The last
// copy is kept there and drawn before anything is asked; a new one is drawn into the same elements, so an open readout and
// the focus stay where they are.
(function tokenlayerAgents(root) {
  "use strict";
  const H = 36e5, DAY = 24 * H, LATE = 5 * 60e3;
  const CARDS = [["both", "Both Macs"], ["m1", "M1"], ["m4", "M4"]], NAME = Object.fromEntries(CARDS), IDS = CARDS.map(([id]) => id);
  /** Bars on the page, and bars in a week, for each span. Six-hour bars fill the page with all there is: no week before it. */
  const SPANS = { "7d": { key: "hours", bars: 168, back: true, each: "1h bars" }, "30d": { key: "six", bars: 120, back: false, each: "6h bars" } };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const fmt = (o) => { const f = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hourCycle: "h23", ...o }); return (t) => f.format(t); };
  const hm = fmt({ hour: "2-digit", minute: "2-digit" }), wd = fmt({ weekday: "short" }), dn = fmt({ day: "numeric" }), month = fmt({ month: "long" }), mon = (t) => month(t).slice(0, 3); // "Sep", as months.js
  const ymd = fmt({ year: "numeric", month: "numeric", day: "numeric" }), date = (t) => `${dn(t)} ${mon(t)}`;
  /** "16:09" today, "Tue 16:09" this week; six days or more away the date comes with it. */
  const clock = (t, now) => ymd(t) === ymd(now) ? hm(t) : Math.abs(t - now) > 6 * DAY ? `${wd(t)} ${date(t)}, ${hm(t)}` : `${wd(t)} ${hm(t)}`;
  const SIX = ["00:00", "06:00", "12:00", "18:00"]; // where a six-hour bar starts
  const WORDS = { "": "No reading", wait: "Reading…", lost: "Could not be read" }; // why a bar has no count (`gap`, below)

  /** The bars on the page: the start of each and, last, the end of the last one; and each card's counts, null where nothing
   * is known. The last bar is always the one holding `now`: a copy from before says nothing about the time since.
   * `gap` says of each bar why nothing may be known: "wait", its count is on its way; "lost", it could not be read; "",
   * nobody knows. `missed`: the page's own last question failed, so nothing is on its way. */
  function bars(a, span, weeks, now, missed) {
    const { key, bars: n } = SPANS[span], s = a[key], hours = key === "hours", t = hours ? s.both.map((_, i) => s.from + i * H) : s.t.slice();
    const until = t[t.length - 1], wait = missed || a.both.now === null && a.blank ? "lost" : "wait";
    const starts = (x) => hours || SIX.includes(hm(x));
    let next = t[t.length - 1] + H, lead = 0;
    for (; next <= now; next += H) if (starts(next)) t.push(next); // the time since that answer
    while (!starts(next)) next += H;
    t.push(next);
    for (let x = t[0] - H; t.length <= n * (weeks + 1); x -= H) if (starts(x)) { t.unshift(x); lead++; } // and before its first bar
    const from = t.length - 1 - n * (weeks + 1), out = { t: t.slice(from, from + n + 1) };
    for (const id of IDS) out[id] = Array.from({ length: n }, (_, i) => s[id][from - lead + i] ?? null);
    out.gap = out.t.slice(0, n).map((x) => {
      if (a.blank || x > until) return wait;
      const part = a.unread.find(([start, end]) => x >= start && x < end);
      return !part ? "" : part[2] ? "lost" : wait;
    });
    return out;
  }
  /** Is there anything known before the bars on the page? */
  const older = (a, span, v) => SPANS[span].back && a.hours.both.some((n, i) => n !== null && a.hours.from + i * H < v.t[0]);
  /** The highest bar: the first of its height, or -1 when nothing was counted. */
  const peak = (all) => { const top = Math.max(0, ...all); return top ? all.indexOf(top) : -1; };
  /** The scale's top: the next round number, and at least 4 so that a single agent is not a full bar. */
  function nice(v) {
    if (v <= 4) return 4;
    const p = 10 ** Math.floor(Math.log10(v));
    return [1, 1.2, 1.5, 2, 3, 4, 5, 6, 8, 10].map((m) => Math.round(m * p * 10) / 10).find((x) => x >= v && Number.isInteger(x));
  }
  /** The midnights from a day before `from` to a day after `to`. Hour by hour, so the day of a clock change is 23 or 25 hours long. */
  function midnights(from, to) {
    const out = [];
    for (let t = Math.floor(from / H) * H - DAY; t <= to + DAY + H; t += H) if (hm(t) === "00:00") out.push(t);
    return out;
  }
  /** What a card says beside its chart: the number, the words after it, and the line below, whose last part is quieter. */
  function facts(a, id, now) {
    const c = a[id], old = now - a.at > LATE, none = { big: c.now === undefined ? "" : "No reading", none: true, unit: "", quiet: "",
      note: id === "both" || a.blank || a.unread.length ? "" : "Nothing from this Mac in the last 30 days" };
    if (typeof c.now !== "number") return none;
    if (c.late) return { big: String(c.now), old: true, unit: (ymd(c.heard) === ymd(now) ? "at " : "") + clock(c.heard, now), warn: true, note: `No word from this Mac since ${clock(c.heard, now)}`, quiet: "" };
    // Numbers from an answer that could not be renewed: they are said with their time, never as now.
    if (old) return { big: String(c.now), old: true, unit: (ymd(a.at) === ymd(now) ? "at " : "") + clock(a.at, now), note: "", quiet: "" };
    const out = id === "both" ? ["m1", "m4"].filter((m) => a[m].late || a[m].now === null).map((m) => NAME[m]) : [];
    return { big: String(c.now), unit: "working now", note: `${c.hour} in the last hour`,
      quiet: out.length ? `${out.join(" and ")} not counted` : c.usual === null ? "" : c.usual === 0 ? "usually none" : `usually ${c.usual}` };
  }
  /** What a card's readout says of one bar: the count, and for both Macs what is counted once or not at all. */
  function said(v, id, i) {
    const n = v[id][i], [one, four] = [v.m1[i], v.m4[i]];
    if (n === null) return [WORDS[v.gap[i]]];
    if (id !== "both") return [String(n)];
    const twice = one !== null && four !== null ? one + four - n : 0;
    return [`${n} working`, ...(twice > 0 ? [`${twice} on both Macs`] : []),
      ...["m1", "m4"].filter((m) => v[m][i] === null).map((m) => `${NAME[m]} not counted`)];
  }
  /** "Fri 14:00 to 15:00"; with its date where the weekday alone could be another week's. */
  const range = (v, i, dated, open) => `${wd(v.t[i])} ${dated ? date(v.t[i]) + ", " : ""}${hm(v.t[i])} to ${open ? "now" : hm(v.t[i + 1])}`;

  /** Three cards with nothing known yet. `n` is undefined while the first answer is awaited, null once it failed. */
  function blank(at, n) {
    const view = { now: n, hour: null, usual: null, heard: null, late: false }, none = () => ({ m1: [null], m4: [null], both: [null] }), hour = Math.floor(at / H) * H;
    let six = hour;
    while (!SIX.includes(hm(six))) six -= H;
    return { at, blank: true, unread: [], m1: view, m4: view, both: view, hours: { from: hour, ...none() }, six: { t: [six], ...none() } };
  }

  // ---------- an answer, checked ----------
  const bad = () => { throw TypeError("unusable answer"); };
  const time = (v) => Number.isFinite(v) && Number.isFinite(new Date(v).getTime()) ? v : bad(), count = (v) => v === null ? null : Number.isInteger(v) && v >= 0 ? v : bad();
  const counts = (s, n) => Object.fromEntries(IDS.map((id) => [id, Array.isArray(s[id]) && s[id].length === n && n > 0 && n < 5000 ? s[id].map(count) : bad()]));
  const view = (c) => {
    const v = { now: count(c.now), hour: count(c.hour), usual: count(c.usual), heard: c.heard === null || c.heard === undefined ? null : time(c.heard), late: c.late === true };
    // A number that is there says when it is from, or has its hour beside it.
    return v.late ? v.now === null || v.heard === null ? bad() : v : (v.now === null) !== (v.hour === null) ? bad() : v;
  };
  /** A copy of the answer with only what this page draws; null when any of it is missing or not a value it can have, so a
   * half answer never reaches the page. */
  function usable(a) {
    try {
      const { hours, six } = a, t = six.t.map(time);
      if (t.some((x, i) => i && x <= t[i - 1])) bad();
      const { now, hour, usual } = view(a.both);
      const unread = a.unread.map(([from, to, failed]) => typeof failed === "boolean" && time(from) < time(to) ? [from, to, failed] : bad());
      return { at: time(a.at), unread, both: { now, hour, usual }, m1: view(a.m1), m4: view(a.m4),
        hours: { from: time(hours.from) % H ? bad() : hours.from, ...counts(hours, hours.both.length) }, six: { t, ...counts(six, t.length) } };
    } catch { return null; }
  }
  /** Days the server has not read, because it has just started or could not, are drawn from the answer before this one. */
  function filled(a, was) {
    if (!a.unread.length || was.blank) return a;
    const missing = (t) => a.unread.some(([from, to]) => t >= from && t < to);
    const fill = (key, start, place) => Object.fromEntries(IDS.map((id) => [id, a[key][id].map((n, i) => missing(start(i)) ? was[key][id][place(start(i))] ?? null : n)]));
    return { ...a, hours: { from: a.hours.from, ...fill("hours", (i) => a.hours.from + i * H, (t) => (t - was.hours.from) / H) },
      six: { t: a.six.t, ...fill("six", (i) => a.six.t[i], (t) => was.six.t.indexOf(t)) } };
  }
  root.TLAgents = { bars, older, peak, nice, midnights, facts, said, range, blank, usable, filled, clock };
  if (typeof document === "undefined" || !document.body || document.body.dataset.page !== "agents") return;

  // ---------- the page ----------
  const $ = (id) => document.getElementById(id);
  const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const KEPT = "tokenlayer.agents.1";
  const ICON = {
    warn: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.2 14.5 13.5h-13z"/><path d="M8 6.5v3.2M8 11.6v.1" stroke-linecap="round"/></svg>',
    clock: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.6V8l2.2 1.4"/></svg>',
  };
  // `now` is this clock's time. `answer.at` is when the numbers are from. `v` is what stands on the page: the bars of a span, `weeks` weeks back.
  // `missed`: the last question got no new count.
  let answer = null, now = 0, v = null, weeks = 0, missed = false, span = new URLSearchParams(location.search).get("span") === "30d" ? "30d" : "7d";
  const each = document.createElement("span"); // how long a bar is, beside the spans
  each.className = "each";
  $("agents-span").after(each);
  const cards = () => [...document.querySelectorAll(".pool")], size = () => SPANS[span].bars;
  const put = (node, words) => { if (node.textContent !== words) node.textContent = words; };

  function build([id, name]) {
    const el = document.createElement("article");
    el.className = "card pool";
    el.id = "card-" + id;
    el.dataset.p = id;
    el.setAttribute("aria-labelledby", "h-" + id);
    el.innerHTML = `<div class="facts"><div class="title">${id === "both" ? "" : '<i class="mac-mark"></i>'}<h2 id="h-${id}">${esc(name)}</h2></div>` +
      '<p class="left"><b></b><span></span></p><p class="note"><span></span><span class="quiet"></span></p></div>' +
      `<div class="plot" tabindex="0" role="slider" aria-label="${esc(name)}: agents over time" aria-valuemin="0"><svg aria-hidden="true"></svg></div>`;
    wire(el);
    return el;
  }
  function fill(el) {
    const f = facts(answer, el.dataset.p, now), [big, unit] = el.querySelector(".left").children, note = el.querySelector(".note"), [words, quiet] = note.querySelectorAll("span");
    big.classList.toggle("none", !!f.none);
    big.classList.toggle("old", !!f.old);
    put(big, f.big);
    put(unit, f.unit);
    note.classList.toggle("warn", !!f.warn);
    if (!!f.warn !== !!note.querySelector("svg")) { if (f.warn) note.insertAdjacentHTML("afterbegin", ICON.warn); else note.querySelector("svg").remove(); }
    put(words, f.note);
    put(quiet, f.quiet);
    draw(el);
  }

  // ---------- the bars ----------
  const MARK = 10; // the count with a line of its own. All cards have one scale: the same height is the same number, so a quiet Mac is low
  const TOP = 24, FOOT = 8, pen = document.createElement("canvas").getContext("2d"); // the pen only measures words
  function geo(plot) {
    const w = plot.clientWidth, h = plot.firstElementChild.clientHeight, x0 = parseFloat(getComputedStyle(plot).getPropertyValue("--gut")) || 0, step = (w - x0) / size();
    return { w, h, x0, step, base: h - FOOT, x: (t) => x0 + (t - v.t[0]) / (v.t[size()] - v.t[0]) * (w - x0) };
  }
  /** A bar from its foot, its top corners a little round. */
  const bar = (x, w, y, h, cls, r) => `<path class="${cls}" d="M${x.toFixed(2)} ${y.toFixed(2)}v${-(h - r).toFixed(2)}q0 ${-r} ${r} ${-r}h${(w - 2 * r).toFixed(2)}q${r} 0 ${r} ${r}v${(h - r).toFixed(2)}z"/>`;
  function draw(el) {
    const plot = el.querySelector(".plot"), id = el.dataset.p, g = geo(plot), all = v[id], max = Math.max(MARK, nice(Math.max(0, ...IDS.flatMap((x) => v[x])))), k = (g.base - TOP) / max, font = getComputedStyle(plot);
    const gap = g.step > 5 ? 1.5 : g.step > 2.5 ? 0.8 : 0.3, wide = g.step - gap, known = !answer.blank && all.some((n) => n !== null);
    let s = "";
    for (const t of midnights(v.t[0], v.t[all.length])) if (t > v.t[0] && t < v.t[all.length] && (span === "7d" || wd(t) === "Mon")) s += `<path class="grid" d="M${g.x(t).toFixed(1)} ${TOP}V${g.base}"/>`;
    s += `<path class="grid" d="M${g.x0} ${TOP}H${g.w}"/><path class="edge" d="M${g.x0} ${g.base}H${g.w}"/>`;
    const long = (words, weight, size = 13) => { pen.font = `${weight} ${size}px ${font.fontFamily}`; return pen.measureText(words).width + words.length * (parseFloat(font.letterSpacing) || 0); };
    // With no room beside the bars, the scale's top stands on its own line, at the left end.
    if (known && !g.x0) s += `<text class="y" x="0" y="${TOP - 6}">${max}</text>`;
    else if (known) for (const [n, y] of [[max, TOP], [0, g.base]]) s += `<text class="y" x="${g.x0 - 9}" y="${y + 4}" text-anchor="end">${n}</text>`;
    // Over the bars, so that they are read against it.
    let mark = "";
    if (known && max > MARK && MARK / max >= 0.15) { // on a taller scale it would lie on the axis
      const y = g.base - MARK * k;
      mark = `<path class="mark" d="M${g.x0} ${y.toFixed(1)}H${g.w}"/>` + (g.x0 ? `<text class="y" x="${g.x0 - 9}" y="${(y + 4).toFixed(1)}" text-anchor="end">${MARK}</text>` : `<text class="y small" x="${g.w + 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="middle">${MARK}</text>`);
    }
    // The stretches nothing is known of. On Both Macs also those only one Mac is known in: the band lies behind its bars.
    const why = all.map((n, i) => n === null || id === "both" && (v.m1[i] === null || v.m4[i] === null) ? v.gap[i] || "none" : "");
    let data = "", words = "";
    for (let i = 1, from = 0; i <= all.length; i++) {
      if (i < all.length && why[i] === why[from]) continue;
      const kind = why[from], x = g.x0 + from * g.step, w = (i - from) * g.step;
      // A moving band that is drawn anew goes on where it was.
      if (kind) data += `<rect class="${{ none: "unread", wait: "wait", lost: "wait still" }[kind]}" x="${x.toFixed(1)}" y="${TOP}" width="${w.toFixed(1)}" height="${g.base - TOP}"${kind === "wait" ? ` style="animation-delay:-${Date.now() % 1800}ms"` : ""}/>`;
      const say = kind === "lost" ? WORDS.lost : kind === "none" && !known && w === g.step * all.length && !facts(answer, id, now).none ? WORDS[""] : "";
      if (say && long(say, 400) + 20 < w) words += `<text class="soft" x="${(x + w / 2).toFixed(1)}" y="${(TOP + g.base) / 2 + 5}" text-anchor="middle">${say}</text>`;
      from = i;
    }
    all.forEach((n, i) => {
      if (!n) return;
      const x = g.x0 + i * g.step + gap / 2, r = Math.min(1.5, wide / 3), one = id === "both" ? Math.min(n, v.m1[i] ?? 0) : 0;
      // Both Macs: the M1 below, and above it what the M4 adds. A conversation on both counts once.
      if (one) data += one === n ? bar(x, wide, g.base, n * k, "tower m1", r) : `<rect class="tower m1" x="${x.toFixed(2)}" y="${(g.base - one * k).toFixed(2)}" width="${wide.toFixed(2)}" height="${(one * k).toFixed(2)}"/>`;
      if (n > one) data += bar(x, wide, g.base - one * k, (n - one) * k, `tower ${id === "both" ? "m4" : id}`, Math.min(r, (n - one) * k));
    });
    const hi = peak(all);
    if (hi >= 0) {
      const t = v.t[hi], n = String(all[hi]), y = g.base - all[hi] * k - 8, open = !weeks && hi === all.length - 1;
      const left = !g.x0 && y < TOP + 12 ? long(String(max), 400, 12) + 10 : g.x0; // clear of the scale's top
      const need = (rest) => long(n, 500) + long(" " + rest, 400) + 3, six = range(v, hi, true, open);
      const rest = span === "7d" ? `${wd(t)} ${hm(t)}` : need(six) <= g.w - left ? six : `${wd(t)} ${date(t)}`; // six hours: from when to when
      const w = need(rest), x = Math.max(left, Math.min(g.w - w, g.x0 + (hi + 0.5) * g.step - w / 2));
      data += `<text class="peak" x="${x.toFixed(1)}" y="${y.toFixed(1)}">${n} <tspan>${rest}</tspan></text>`;
    }
    data += mark + words;
    plot.firstElementChild.innerHTML = `${s}<g class="data">${data}</g>`;
    plot.setAttribute("aria-valuemax", all.length - 1);
    if (hand === null) {
      plot.setAttribute("aria-valuenow", all.length - 1);
      const f = facts(answer, id, now);
      plot.setAttribute("aria-valuetext", weeks ? daysSaid() : [`${f.big} ${f.unit}`.trim(), f.note, f.quiet, hi >= 0 ? `most ${all[hi]}, ${range(v, hi, span === "30d", !weeks && hi === all.length - 1)}` : ""].filter(Boolean).join(", "));
    }
  }
  const daysSaid = () => `${date(v.t[0])} to ${date(v.t[size()] - 1)}`;
  function ruler() {
    const box = $("days"), w = box.clientWidth, end = v.t[size()], x = (t) => (t - v.t[0]) / (end - v.t[0]) * w, long = span === "30d", small = w / 7 < 50; // the same height on both spans
    $("agents").classList.toggle("tight", small);
    const day = (cls, px, html) => { const d = document.createElement("span"); d.className = cls; d.style.left = px + "px"; d.innerHTML = html; return d; };
    const nights = midnights(v.t[0], end), row = long ? nights.filter((t) => wd(t) === "Mon").map((t) => day("d", x(t), date(t)))
      : nights.slice(1).map((t, i) => { const from = nights[i], mid = (from + t) / 2, d = day("d", x(mid), `${wd(mid)}${small ? "<br>" : " "}${dn(mid)}`); d.at = mid; return d; });
    const today = weeks ? null : day("d is-now", w, "Now");
    box.replaceChildren(...row, ...(today ? [today] : []), $("at"));
    // A day that would reach over an end, or touch "Now", gives way.
    const right = today ? w - today.offsetWidth - 8 : w;
    for (const d of row) { const px = parseFloat(d.style.left), half = d.offsetWidth / 2; if (px - half < 0 || px + half > right) d.remove(); }
    if (weeks) root.TLMonths(row, [Infinity, Infinity], small); // another week: its month, as on Usage limits
  }

  // ---------- the hand: one bar, read on every card at once ----------
  let hand = null; // { t, p }: the start of the bar, and the card it is read from
  let touch = null; // the finger that came down first on a chart: its id, where, and the way it went: "", "side" or "scroll"
  const clamp = (i) => Math.min(size() - 1, Math.max(0, i));
  /** The bar holding a time. */
  const holding = (t) => { let i = 0; while (i < size() - 1 && v.t[i + 1] <= t) i++; return i; };
  function setHand(i, p) {
    const at = $("at"), was = hand;
    hand = i === null ? null : { t: v.t[i], p };
    for (const x of document.querySelectorAll(".val, .plot .hand")) x.remove();
    at.hidden = i === null;
    $("agents").classList.toggle("reading", i !== null);
    const ds = [...document.querySelectorAll(".limits .d")];
    if (i === null) {
      ds.forEach((d) => d.classList.remove("under"));
      if (was) cards().forEach(draw); // its words for a screen reader are the card's own again
      return;
    }
    const w = $("days").clientWidth, x = (i + 0.5) / size() * w;
    at.textContent = range(v, i, weeks > 0 || span === "30d", !weeks && i === size() - 1);
    const half = at.offsetWidth / 2, mid = Math.min(w - half, Math.max(half, x));
    at.style.left = mid + "px";
    // A day half under the label would read as another word. "Now" hangs from its right end, the days from their middle.
    ds.map((d) => { const px = parseFloat(d.style.left), own = d.offsetWidth; return Math.abs((d.classList.contains("is-now") ? px - own / 2 : px) - mid) < half + own / 2 + 2; })
      .forEach((on, n) => ds[n].classList.toggle("under", on));
    for (const el of cards()) {
      const id = el.dataset.p, plot = el.querySelector(".plot"), g = geo(plot), [first, ...more] = said(v, id, i);
      const val = document.createElement("div"), band = document.createElement("div"), left = g.x0 + i * g.step;
      val.className = "val";
      val.innerHTML = esc(first) + more.map((m) => `<small>${esc(m)}</small>`).join("");
      band.className = "hand band";
      band.style.width = Math.max(3, g.step) + "px";
      band.style.transform = `translateX(${left + (g.step - Math.max(3, g.step)) / 2}px)`;
      plot.append(band, val);
      const bw = val.offsetWidth, right = left + g.step + 8;
      val.style.left = (right + bw > g.w ? left - 8 - bw : right) + "px";
      val.style.top = TOP + 4 + "px";
      plot.setAttribute("aria-valuenow", i);
      if (id === p) plot.setAttribute("aria-valuetext", `${at.textContent}: ${[first, ...more].join(", ")}`);
    }
  }

  function wire(el) {
    const plot = el.querySelector(".plot"), p = el.dataset.p;
    const read = (e) => {
      const g = geo(plot), i = clamp(Math.floor((e.clientX - plot.getBoundingClientRect().left - g.x0) / g.step));
      if (!hand || hand.t !== v.t[i] || hand.p !== p) setHand(i, p);
    };
    // A finger opens it with a tap or by moving sideways. One that scrolls opens nothing, and closes what was open.
    const mine = (fn) => (e) => { if (e.pointerType === "touch" && touch && touch.id === e.pointerId) fn(e); }; // any other finger changes nothing
    const follow = mine((e) => {
      const dx = Math.abs(e.clientX - touch.x), dy = Math.abs(e.clientY - touch.y);
      touch.way ||= Math.max(dx, dy) <= 6 ? "" : dx > dy ? "side" : "scroll"; // the first way it goes is the one it keeps
      if (touch.way === "side") read(e);
    });
    plot.addEventListener("pointerdown", (e) => {
      if (e.pointerType !== "touch") return read(e);
      // A first finger is always "primary": one that never came back up (its element went) holds nothing back.
      if (!touch || e.isPrimary) touch = { id: e.pointerId, x: e.clientX, y: e.clientY, way: "" };
    });
    plot.addEventListener("pointermove", (e) => { if (e.pointerType === "touch") follow(e); else read(e); });
    plot.addEventListener("pointerup", mine((e) => { follow(e); if (!touch.way) read(e); touch = null; }));
    plot.addEventListener("pointercancel", mine(() => { touch = null; setHand(null); }));
    plot.addEventListener("pointerleave", (e) => { if (e.pointerType !== "touch") setHand(null); });
    plot.addEventListener("blur", () => setHand(null));
    plot.addEventListener("focus", () => { if (plot.matches(":focus-visible") && hand === null) setHand(size() - 1, p); });
    // One bar a press, a day with Shift or Page Up and Page Down, Home and End to the first and the last bar.
    plot.addEventListener("keydown", (e) => {
      const last = size() - 1, i = hand ? holding(hand.t) : last, day = span === "7d" ? 24 : 4, step = e.shiftKey ? day : 1;
      const go = { ArrowLeft: i - step, ArrowDown: i - step, ArrowRight: i + step, ArrowUp: i + step, PageUp: i - day, PageDown: i + day, Home: 0, End: last }[e.key];
      if (e.key === "Escape") return setHand(null);
      if (go === undefined) return;
      e.preventDefault();
      setHand(clamp(go), p);
    });
  }
  document.addEventListener("pointerdown", (e) => {
    if (touch && e.pointerType === "touch" && e.pointerId !== touch.id && !e.isPrimary) return; // a second finger while the first one reads
    if (!e.target.closest(".plot")) setHand(null);
  });

  // ---------- draw and ask ----------
  function show(a) {
    answer = a;
    if (!cards().length) $("cards").replaceChildren(...CARDS.map(build)); // always the same three: they stay, and are filled anew
    tell();
  }
  /** Puts the page at this clock's time: for a new answer, for a minute gone by without one, and for other days. */
  function tell() {
    const held = hand, end = held && held.t === v.t[size() - 1];
    now = Math.max(answer.at, Date.now());
    v = bars(answer, span, weeks, now, missed);
    ruler();
    for (const b of $("agents-span").children) b.setAttribute("aria-pressed", String(b.dataset.value === span));
    put(each, SPANS[span].each);
    $("to-now").hidden = !weeks;
    $("later").setAttribute("aria-disabled", String(!weeks));
    $("earlier").setAttribute("aria-disabled", String(answer.blank || !older(answer, span, v)));
    if (weeks || $("shown").textContent) put($("shown"), weeks ? daysSaid() : "Now");
    cards().forEach(fill);
    if (held) setHand(end ? size() - 1 : holding(held.t), held.p);
    if (!answer.blank) stamp($("updated").classList.contains("stale") || Date.now() - answer.at > LATE);
  }
  /** "Updated 17:00", with the clock mark when the numbers on screen could not be renewed. */
  function stamp(late) {
    const u = $("updated"), words = answer.blank ? (late ? "No reading" : "Reading…") : "Updated " + clock(answer.at, now);
    u.classList.toggle("stale", late);
    u.innerHTML = (late ? ICON.clock : "") + esc(words);
  }
  /** Other days come in from the side they lie on; by keyboard they are just there, even in the middle of a slide. */
  function slide(e, side) {
    for (const x of $("days").getAnimations()) x.cancel(); // the ruler stays from draw to draw; the bars are new each time
    if (e.detail && !calm()) for (const x of [$("days"), ...document.querySelectorAll(".plot .data")])
      x.animate([{ opacity: 0.25, transform: `translateX(${side}px)` }, { opacity: 1, transform: "none" }], { duration: 180, easing: "cubic-bezier(0.23, 1, 0.32, 1)" });
  }
  function go(n, e) {
    const side = n > weeks ? -16 : 16, focused = document.activeElement === $("to-now");
    weeks = n;
    tell();
    if (focused && !weeks) $("earlier").focus({ preventScroll: true }); // its own button has gone
    slide(e, side);
  }
  const steps = (id, to) => $(id).addEventListener("click", (e) => { if ($(id).getAttribute("aria-disabled") !== "true") go(to(), e); });
  steps("earlier", () => weeks + 1);
  steps("later", () => weeks - 1);
  steps("to-now", () => 0);
  $("agents-span").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b || b.dataset.value === span) return;
    span = b.dataset.value;
    weeks = 0;
    // The address keeps the span, so a reload or a saved link opens the same one.
    const url = new URL(location.href);
    if (span === "7d") url.searchParams.delete("span"); else url.searchParams.set("span", span);
    history.replaceState(null, "", url);
    tell();
    slide(e, 0);
  });

  /** Reads once. True while the server works on a newer answer than the one it gave. */
  async function get(force, mine) {
    const r = await fetch("/api/agents-page", { cache: "no-store", signal: AbortSignal.timeout(20e3), headers: force ? { "X-Tokenlayer-Refresh": "1" } : {} });
    if (!r.ok) throw Error("HTTP " + r.status);
    const got = usable(await r.json()) || bad();
    // A late answer changes nothing: not when something was asked after it, and not when it is from before what is drawn.
    if (mine !== turn || (!answer.blank && got.at < answer.at)) return false;
    const a = filled(got, answer), marked = got.at === answer.at && $("updated").classList.contains("stale"); // the same numbers keep their mark
    show(a);
    stamp(marked || Date.now() - a.at > LATE);
    try {
      const other = kept(); // another tab may have kept a newer one
      if (!other || other.at <= a.at) localStorage.setItem(KEPT, JSON.stringify(a));
    } catch { /* A full or blocked store only costs the next page its head start. */ }
    if (r.headers.get("X-Tokenlayer-Old") === "1") throw Error("The new count failed: these are the numbers from before it");
    return r.headers.get("X-Tokenlayer-Pending") === "1";
  }
  // The server hands out its last answer at once, however old, and works out the next one behind it: come back for that one.
  const AGAIN = [250, 500, 1000, 2000, 4000, 8000];
  let turn = 0, asked = 0, running = false;
  /** A hidden page asks for nothing: not at its first load, and not between two tries. */
  async function ask(force) {
    if (document.hidden) return;
    const mine = ++turn;
    asked = Date.now();
    running = true;
    let failed = false;
    try {
      let more = await get(force, mine);
      for (const ms of AGAIN) {
        if (!more || mine !== turn) break;
        await new Promise((r) => setTimeout(r, ms));
        if (mine !== turn || document.hidden) break;
        more = await get(false, mine);
      }
    } catch { failed = true; }
    if (mine !== turn) return;
    running = false;
    const other = missed !== failed;
    missed = failed;
    if (failed && answer.blank) show(blank(Date.now(), null)); else if (other) tell();
    stamp(failed || answer.blank || Date.now() - answer.at > LATE);
  }
  const busy = (on) => $("refresh-now").setAttribute("aria-busy", String(on));
  /** The page's minute: its clock moves on, whether or not an answer comes. */
  const minute = () => {
    if (document.hidden) return;
    tell();
    if (!running && Date.now() - asked >= 55e3) void ask(false);
  };
  /** Looked at again: the clock is put right, and an answer older than 15 seconds is asked for anew at once. */
  const back = () => {
    tell();
    if (!running && (answer.blank || Date.now() - answer.at > 15e3)) void ask(false);
  };
  /** The answer of the last visit, unless it is too old to help or from a clock that was wrong. */
  function kept() {
    try {
      const a = usable(JSON.parse(localStorage.getItem(KEPT))), age = a && Date.now() - a.at;
      if (a && age < 4 * DAY && age > -LATE) return a;
      localStorage.removeItem(KEPT);
    } catch { /* No store: the page starts without one. */ }
    return null;
  }

  show(kept() || blank(Date.now()));
  stamp(false);
  let refreshing = 0;
  $("refresh-now").addEventListener("click", async () => { busy(++refreshing > 0); await ask(true); busy(--refreshing > 0); });
  let width = $("agents").clientWidth;
  new ResizeObserver(() => {
    const w = $("agents").clientWidth;
    if (w === width) return;
    width = w;
    tell();
  }).observe($("agents"));
  setInterval(minute, 60e3);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) back(); });
  root.addEventListener("pageshow", (e) => { if (e.persisted) back(); });
  busy(true);
  void ask(false).then(() => busy(refreshing > 0));
})(globalThis);
