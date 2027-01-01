// Claude routing: draws GET /api/routing-page. Which account serves now, why, and what comes next: a card per account on one
// shared time axis, then the order they go in, who uses it, and what changed. The server reads and works out everything
// (src/routing/answer.ts); here it is only said and drawn. Unknown is null and is never drawn or read as 0.
// An answer is read into a checked copy (usable) before anything on the page or in the browser's store changes. The last copy
// is drawn before anything is asked. It is kept without the threads and the projects: their names stay out of the store.
(function tokenlayerRoute(root) {
  "use strict";
  const MIN = 6e4, H = 60 * MIN, DAY = 24 * H, LATE = 5 * MIN;
  /** The plan shows four days back and ten ahead, as Usage limits does. */
  const BACK = 96 * H, AHEAD = 240 * H;
  /** From the foot of a bar up. */
  const FAMILIES = [["opus", "Opus"], ["sonnet", "Sonnet"], ["haiku", "Haiku"], ["other", "Unknown models"], ["fable", "Fable"]], KEYS = FAMILIES.map(([k]) => k);
  const SPANS = { "48h": { n: 48, starts: null }, "7d": { n: 28, starts: ["00:00", "06:00", "12:00", "18:00"] }, "30d": { n: 30, starts: ["00:00"] } };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const fmt = (o) => { const f = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hourCycle: "h23", ...o }); return (t) => f.format(t); };
  const hm = fmt({ hour: "2-digit", minute: "2-digit" }), wd = fmt({ weekday: "short" }), dn = fmt({ day: "numeric" }), month = fmt({ month: "long" }), mon = (t) => month(t).slice(0, 3); // the short form is "Sept" in some browsers
  const ymd = fmt({ year: "numeric", month: "numeric", day: "numeric" }), date = (t) => `${dn(t)} ${mon(t)}`;
  /** As Usage limits writes it: "Tue 16:09"; six days or more away "Tue 3, 16:09". Beyond twenty days the 3rd could be another
   * month's, so that is said too. */
  const when = (t, now) => { const far = Math.abs(t - now); return `${wd(t)} ${far > 20 * DAY ? date(t) + ", " : far > 6 * DAY ? dn(t) + ", " : ""}${hm(t)}`; };
  /** "16:09" today, else as `when`. */
  const clock = (t, now) => ymd(t) === ymd(now) ? hm(t) : when(t, now);
  /** What the forecast says is said to ten minutes within three hours, and to the hour after that. */
  const about = (t, now) => { const step = t - now < 3 * H ? 10 * MIN : H; return Math.max(t > now ? now : -Infinity, Math.round(t / step) * step); };
  /** A time ahead as the page says it: exact when the hub named it (a card says "Paused until 20:37" then), else about. */
  const ahead = (a, t, now) => a.accounts.some((c) => c.out && c.out.until !== null && Math.abs(c.out.until - t) < MIN) ? t : about(t, now);
  const soonish = (a, t, now) => clock(ahead(a, t, now), now);
  /** The Monday of a moment's week in Israel, as a name for that week. */
  const monday = (t) => { const [d, m, y] = ymd(t).split("/").map(Number), day = Date.UTC(y, m - 1, d); return day - (new Date(day).getUTCDay() + 6) % 7 * DAY; };
  /** Whether a list read at `at` still is what its button says: this week's list of before Monday is last week's. */
  const holds = (win, at, now) => win !== "week" && win !== "lastweek" || monday(at) === monday(now);
  const pct = (n) => (n > 0 && n < 1 ? "<1" : Math.round(n)) + "%";
  const count = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
  function tok(n) {
    const [size, unit] = n >= 999.5 * 1e6 ? [1e3 * 1e6, "B"] : n >= 999.5e3 ? [1e6, "M"] : n >= 1e3 ? [1e3, "K"] : [1, ""], v = n / size;
    return (v < 10 && size > 1 ? v.toFixed(1).replace(".0", "") : String(Math.round(v))) + unit;
  }
  const sum = (fam) => KEYS.reduce((n, k) => n + (fam[k] || 0), 0);
  const inside = (spans, t) => spans.some(([a, b]) => t >= a && t < b);

  // ---------- what a card says ----------
  /** What the hub could not renew is said with its time, never as now. */
  const old = (at, now) => at === null || now - at > LATE;
  /** Why an account takes nothing, as long as that reason still holds. */
  const outOf = (c, now) => c.out && (c.out.until === null || c.out.until > now) ? c.out : null;
  const SHUT = { empty: "empty", five: "paused", paused: "paused", out: "out" };
  /** Why the one that serves is the one. Nothing is said that the answer does not show, and nothing while the order is not confirmed. */
  function reason(a, c, now) {
    if (!a.order || a.order.rule === null) return "";
    const others = a.accounts.filter((x) => x !== c && !x.gone);
    if (!others.length) return "the only account";
    const shut = others.map((x) => outOf(x, now)).filter(Boolean);
    if (shut.length === others.length) return others.length === 1 ? `the other is ${SHUT[shut[0].why]}` : "the others are out";
    if (a.order.rule === "off") return "the hub's own order";
    if (a.order.rule === "no-clock") return "no reset time is known";
    const free = others.filter((x) => !outOf(x, now));
    return a.order.rule === "reset" && c.week !== null && free.every((x) => x.week === null || x.week >= c.week) ? "its week ends first" : "";
  }
  /** Whose requests went through in the last quarter of an hour before they were read: "own", "other" or "nobody". Null when
   * that is not known: they were not read, or too long before `at`, or one of them names no account. */
  const RECENT = 15 * MIN;
  function lately(a, c, at) {
    if (a.served_at === null || a.failed.includes("served") || at - a.served_at > LATE) return null;
    const near = (t) => t !== null && t <= a.served_at && t > a.served_at - RECENT;
    return near(c.last) ? "own" : near(a.loose_last) ? null : a.accounts.some((x) => x !== c && near(x.last)) ? "other" : "nobody";
  }
  // Chart stretches bridge quiet slots. On older answers only the last request can prove service.
  const servedBy = (a, c, at) => a.served_at !== null && at - a.served_at <= LATE &&
    [c.order_last, c.last].some(t => t != null && t <= at && t > at - RECENT);
  /** The card's line under its number: [what it does, the words after it]. `on`: it serves now. `serves` is where the hub sends
   * new work; threads that began elsewhere stay there. So only an account with requests of its own is said to serve. */
  function status(a, c, now) {
    const say = (strong, rest = "", on = false) => ({ strong, rest, on });
    if (c.gone) return say(c.gone === "disabled" ? "Disabled" : "Signed out", "on the hub");
    if (!a.order || c.serves === null) return say("", a.order ? "not known who serves" : "");
    const on = c.serves !== "none", names = Array.isArray(c.serves) ? " " + c.serves.join(", ") : "";
    const late = old(a.order.at, now), who = !late ? lately(a, c, now) : servedBy(a, c, a.order.at) ? "own" : null, at = clock(a.order.at, now), first = "First in line" + (names && " for" + names);
    if (late) return on ? say(who === "own" ? `Served${names} at ${at}` : `${first} at ${at}`) : who === "own" && !c.out ? say(`Still used at ${at}`) : say("", `waited at ${at}`);
    // Refused requests are not in the record, so it is "served" and not "asked".
    if (on) return who === "own" ? say(`Serving${names} now`, names ? "" : reason(a, c, now), true) : say(first, who === "other" ? "nothing served yet" : who === "nobody" ? "nothing served in 15 min" : "");
    const out = outOf(c, now), until = out && out.until;
    if (out && out.why === "empty") return say("Empty now", until ? `back ${clock(until, now)}` : "");
    if (out && out.why === "out") return say("Not used now", "the hub counts it out");
    if (out) return say(until ? `Paused until ${clock(until, now)}` : "Paused", out.why === "five" ? "5-hour limit" : "");
    if (who === "own") return say("Still used", "by threads from before", true);
    const next = c.plan.find(([, end]) => end > now);
    // The plan says it should serve, and the hub says it does not: no time is said then.
    if (next) return next[0] > now ? say("Next", `about ${soonish(a, next[0], now)}`) : say("Next");
    return c.line.length ? say("Waiting", "not needed for 10 days") : say("Waiting");
  }
  function facts(a, c, now) {
    const none = c.left === null, late = a.plan_at !== null && old(a.plan_at, now);
    return { big: none ? c.gone || a.plan_at !== null || a.plan_lost ? "No reading" : "" : pct(c.left), none, old: !none && late, unit: none ? "" : late ? `left at ${clock(a.plan_at, now)}` : "left", ...status(a, c, now),
      fable: c.fable === null ? "" : c.fable > 0 ? `Fable ${pct(c.fable)} left` : `Fable empty${c.fable_until !== null && c.fable_until > now ? `, back ${clock(c.fable_until, now)}` : ""}` };
  }
  /** Why no line goes on into the days ahead; null when it does. */
  function noPlan(a) {
    if (!a.order || a.plan_at === null || a.accounts.some((c) => c.line.length)) return null;
    const { rule } = a.order;
    if (a.order.held) return "No plan until the hub is read again";
    return rule === "split" ? "No plan while both serve" : rule === "no-clock" ? "No plan: no reset time is known" : rule === null ? "No plan: the order is not confirmed"
      : a.accounts.some((c) => !c.gone && c.left === null) ? "No plan: one account has no reading" : "No plan";
  }

  // ---------- the lines ----------
  const between = (p, n, t) => n[0] === p[0] ? n[1] : p[1] + (n[1] - p[1]) * (t - p[0]) / (n[0] - p[0]);
  /** What a line says at a time: null outside it. At a reset, what is there after it. */
  function valueAt(pts, t) {
    if (!pts.length || t < pts[0][0] || t > pts[pts.length - 1][0]) return null;
    let i = pts.length - 1;
    while (i > 0 && pts[i][0] > t) i--;
    return i === pts.length - 1 ? pts[i][1] : between(pts[i], pts[i + 1], t);
  }
  /** A line from `a` to `b`, with its level at both ends. Of a reset at `b` only what was before it. */
  function cut(pts, a, b) {
    const out = [];
    pts.forEach((n, i) => {
      const p = pts[i - 1], end = out[out.length - 1];
      if (p && p[0] < a && n[0] > a) out.push([a, between(p, n, a)]);
      if (n[0] >= a && n[0] <= b && !(end && end[0] === b)) out.push(n);
      if (p && p[0] < b && n[0] > b && b > a) out.push([b, between(p, n, b)]);
    });
    return out;
  }
  /** What was left at a time that has passed: from a reading, or null. */
  const leftAt = (c, t) => { for (const s of c.past) { const v = s.kind === "unknown" ? null : valueAt(s.pts, t); if (v !== null) return v; } return null; };
  /** Who served then, as far as the hub's requests say. "unknown": there is no record, or it names no account the hub still
   * has, which is not the same as nobody. */
  function servedAt(a, c, t) {
    if (inside(c.served, t)) return "own";
    if (a.accounts.some((x) => x !== c && inside(x.served, t))) return "other";
    if (inside(a.loose, t)) return "unknown";
    return a.served_at === null || a.since === null || t < a.since || t > a.served_at ? "unknown" : "nobody";
  }
  const PAST = { own: "served", other: "waited", nobody: "no request went through", unknown: "not known who served" };
  /** The readout of a card at a time of the plan: the number, and what the account does then. */
  function said(a, c, t, now) {
    if (t === now) { const f = facts(a, c, now); return [f.none ? "No reading" : f.big, [f.strong, f.rest].filter(Boolean).join(", ")].filter(Boolean); }
    if (t < now) {
      const v = leftAt(c, t), did = servedAt(a, c, t);
      return [v === null ? "No reading" : pct(v), v === 0 && did !== "own" ? "empty" : PAST[did], ...(c.back.some((r) => r.t === t) ? [c.back.find((r) => r.t === t).saved ? "a saved reset was used" : "its week began anew"] : [])];
    }
    const v = valueAt(c.line, t), last = c.line.length ? c.line[c.line.length - 1][0] : 0; // what serves at the forecast's own end has not stopped there
    return v === null ? ["Not known"] : [pct(v), inside(c.plan, t) || (t === last && c.plan.some(([, b]) => b === t)) ? "serves": v === 0 ? "empty" : "waits"];
  }
  /** Where the plan's line comes back up. */
  const backs = (c) => c.line.filter((p, i) => i && c.line[i - 1][0] === p[0] && p[1] > c.line[i - 1][1]).map(([t]) => t);
  /** The times the readout stops at. */
  const stops = (c, now) => [...new Set([now, ...c.plan.flat(), ...backs(c), ...c.back.map((r) => r.t)])].sort((x, y) => x - y);
  /** Stretches ahead in which nobody can serve, from the plan's start on: also while an account with something left is paused.
   * Without a stretch to serve in, the forecast's own "empty" is where it starts. */
  function nobody(a, end) {
    const spans = a.accounts.flatMap((c) => c.plan).sort((x, y) => x[0] - y[0]), out = [];
    let t = spans.length ? a.plan_at : a.empty_at;
    if (t === null) return [];
    for (const [x, y] of spans) { if (x - t > H) out.push([t, x]); t = Math.max(t, y); }
    if (end - t > H) out.push([t, end]);
    return out;
  }
  /** Until when nobody can serve, while nobody can now, however near that is. Null when somebody can, or when that is not known as of now. */
  function shutUntil(a, now) {
    if (!a.accounts || !a.order || old(a.order.at, now) || old(a.plan_at, now) || a.accounts.some((c) => !c.gone && c.serves !== "none")) return null;
    const next = Math.min(...a.accounts.flatMap((c) => c.plan).filter(([, until]) => until > now).map(([from]) => from));
    return next > now && next < now + AHEAD ? next : null;
  }
  /** What the chart says ahead of now, the most wanted first: at which end of the chart, when, and what. `ring`: the level there. */
  function moments(a, c, now) {
    const run = c.plan.find(([, b]) => b > now), out = [], end = now + AHEAD;
    if (!run) return out;
    const [from, until] = run, level = (t) => { const p = cut(c.line, now, t); return p.length ? p[p.length - 1][1] : 0; };
    const last = until >= c.line[c.line.length - 1][0], taken = a.accounts.some((x) => x !== c && x.plan.some(([s, e]) => Math.abs(s - until) < MIN && e > until));
    if (from > now) out.push({ t: from, up: true, words: "Takes over", ring: valueAt(c.line, from) });
    if (!last && until < end) out.push({ t: until, up: false, words: taken ? "Hands over" : level(until) < 0.05 ? "Empty" : "Stops", ring: level(until) });
    const back = backs(c).find((t) => t > now);
    if (back !== undefined && back < end) out.push({ t: back, up: true, words: "Back", quiet: from > now, ring: null });
    return out;
  }

  // ---------- the bars ----------
  /** The bars of a span, the last one holding `now`: `t` has where each begins, and the end. */
  function grid(span, now) {
    const { n, starts } = SPANS[span], ok = (t) => !starts || starts.includes(hm(t)), t = [];
    let x = Math.floor(now / H) * H;
    while (!ok(x)) x -= H;
    let end = x + H;
    while (!ok(end)) end += H;
    for (; t.length < n; x -= H) if (ok(x)) t.unshift(x);
    return [...t, end];
  }
  /** Each card's bars on that grid. `gap` says of each why nothing is known: "wait", it is on its way; "lost", it could not
   * be read; "none", there was no record yet; "" when it is known. */
  function bars(a, span, now, missed) {
    const t = grid(span, now), b = a.bars[span], at = new Map(b ? b.starts.map((s, i) => [s, i]) : []), why = missed || a.failed.includes(span) ? "lost" : "wait", cards = {};
    const place = t.slice(0, -1).map((s) => at.get(s) ?? -1);
    for (const c of a.accounts || []) {
      const own = b && b.by[c.key], pick = (list) => place.map((i) => i < 0 || !list ? 0 : list[i]);
      cards[c.key] = { fam: Object.fromEntries(KEYS.map((k) => [k, pick(own && own.fam[k])])), limits: pick(own && own.limits) };
    }
    const all = Object.values(cards).flatMap((c) => t.slice(1).map((_, i) => KEYS.reduce((n, k) => n + c.fam[k][i], 0)));
    return { t, cards, max: nice(Math.max(0, ...all)), gap: place.map((i, j) => i < 0 ? why : b.first === null || t[j + 1] <= b.first ? "none" : "") };
  }
  /** The scale's top: the next round number. Every card has the same one. */
  function nice(v) {
    if (!(v > 0)) return 1;
    const p = 10 ** Math.floor(Math.log10(v));
    return [1, 1.2, 1.5, 2, 3, 4, 5, 6, 8, 10].map((m) => m * p).find((x) => x >= v * 0.9999);
  }
  const famAt = (card, i) => Object.fromEntries(KEYS.map((k) => [k, card.fam[k][i]]));
  const total = (card) => ({ fam: Object.fromEntries(KEYS.map((k) => [k, card.fam[k].reduce((x, y) => x + y, 0)])), limits: card.limits.reduce((x, y) => x + y, 0) });
  /** "Fri 14:00 to 15:00"; a day by its name. */
  function range(v, span, i) {
    const t = v.t[i], open = i === v.t.length - 2;
    return span === "30d" ? `${wd(t)} ${date(t)}${open ? " so far" : ""}` : `${wd(t)} ${span === "7d" ? date(t) + ", " : ""}${hm(t)} to ${open ? "now" : hm(v.t[i + 1])}`;
  }
  function midnights(from, to) {
    const out = [];
    for (let t = Math.floor(from / H) * H - DAY; t <= to + DAY + H; t += H) if (hm(t) === "00:00") out.push(t);
    return out;
  }

  // ---------- the order ----------
  const NAMES = { reset: "Soonest reset goes first", "no-clock": "Soonest reset goes first", split: "Fable split" };
  const STATES = { on: "On", off: "Off", partly: "Partly on", changing: "Changing", unknown: "Not confirmed" };
  /** The order's card. Its name is that of the rule that runs, or of the one that would. */
  function orderWords(o, now) {
    const off = o.off, since = o.since === null ? "" : `since ${clock(o.since, now)}`;
    const what = off ? "every model may use either account" : o.rule === "split" && o.fable ? `Fable goes to ${o.fable}` : o.rule === "no-clock" ? "no reset time is known now" : "";
    return { name: NAMES[o.when] || "Order of the accounts", state: STATES[o.state], tone: o.state === "off" ? "off" : o.state === "on" ? "" : "warn", since: [o.state === "on" || o.state === "off" ? since : "", what].filter(Boolean).join(", "),
      // The change that was just made is not offered again before the hub was read after it.
      press: o.held && (o.state === "unknown" || (o.held === "off") !== off) ? "" : off ? "Turn on" : "Turn off" };
  }
  const APPLIED = { ON: "on", ON_WAIT_AT_CAP: "on", DEGRADED: "partly", OFF: "off", APPLYING: "changing" };
  /** The answer after a change made here, `to` "off" or "partition", over at `at` on the server's clock. What was read of the
   * hub before that is the order of before: until a newer one is there the order is what the change's own answer confirmed
   * (`applied`; null: it gave none), and who serves is not known. */
  // A switch is dated at the change itself while the hub has yet to confirm it.
  const readBack = (o, change) => o.at > change.at || o.at === change.at && o.state !== "changing" && !o.held;
  function after(a, change) {
    if (!change || !a.order || readBack(a.order, change)) return a;
    const { at, to, applied } = change, state = APPLIED[applied] || "unknown";
    return { ...a, empty_at: null, accounts: a.accounts.map((c) => ({ ...c, serves: null, line: [], plan: [] })),
      order: { ...a.order, at, state, off: applied === "OFF", rule: null, since: state === "unknown" ? null : at, notice: null, held: to } };
  }
  /** The question before the switch, in the words it had before. */
  function question(o) {
    const on = o.off;
    if (!on) return "Every model will use both accounts at normal priority. " + (o.when === "reset" || o.when === "no-clock" ? "The account whose week resets first will no longer go first."
      : o.when === "split" ? "Fable can use the other account’s weekly allowance too." : "The hub did not say which rule this turns off.");
    if (o.when === "split") return "Fable will prefer the Fable account, and other models will prefer the other account. If one runs out, the other takes over.";
    if (o.when === null) return "The hub did not say which rule this turns on.";
    return "Everything will go to the account whose week resets first. When it runs out, the other takes over." +
      (o.when === "no-clock" ? ` No reset time is known now. Until one is, Fable goes to ${o.fable || "the Fable account"} first and everything else to ${o.other || "the other account"} first.` : "");
  }

  // ---------- an answer, checked ----------
  const bad = () => { throw TypeError("unusable answer"); };
  const num = (v) => Number.isFinite(v) ? v : bad(), size = (v) => num(v) >= 0 ? v : bad(), time = (v) => Number.isFinite(new Date(num(v)).getTime()) ? v : bad();
  const or = (read) => (v) => v === null ? null : read(v), list = (v, read) => Array.isArray(v) && v.length < 5000 ? v.map(read) : bad();
  const part = (v) => num(v) >= 0 && v <= 100 ? v : bad(), flag = (v) => typeof v === "boolean" ? v : bad();
  const str = (v) => typeof v === "string" ? v : bad(), oneOf = (all) => (v) => all.includes(v) ? v : bad();
  // The page's own words never hold an address; a thread's title is a person's, and may.
  const word = (v) => str(v).includes("@") ? bad() : v;
  const pair = (read) => (p) => Array.isArray(p) && p.length === 2 ? [time(p[0]), read(p[1])] : bad(), span = (p) => { const [a, b] = pair(time)(p); return a <= b ? [a, b] : bad(); };
  const family = (read) => (f) => Object.fromEntries(Object.entries(f).map(([k, v]) => [oneOf(KEYS)(k), read(v)]));
  const some = (o, names, read) => Object.fromEntries(Object.entries(o).filter(([k]) => names.includes(k)).map(([k, v]) => [k, read(v)]));
  const line = (v) => { const pts = list(v, pair(part)); return pts.some((p, i) => i && p[0] < pts[i - 1][0]) ? bad() : pts; };
  const cardOf = (c) => ({ key: word(c.key), name: word(c.name), handle: or(word)(c.handle), gone: oneOf([null, "disabled", "signed-out"])(c.gone),
    serves: Array.isArray(c.serves) ? list(c.serves, word) : oneOf([null, "all", "none"])(c.serves), out: or((o) => ({ why: oneOf(Object.keys(SHUT))(o.why), until: or(time)(o.until) }))(c.out),
    left: or(part)(c.left), reset: or(time)(c.reset), read_at: or(time)(c.read_at), fable: or(part)(c.fable), fable_until: or(time)(c.fable_until),
    past: list(c.past, (s) => ({ kind: oneOf(["read", "same", "unknown"])(s.kind), pts: line(s.pts) })), back: list(c.back, (r) => ({ t: time(r.t), saved: flag(r.saved) })),
    line: line(c.line), plan: list(c.plan, span), served: list(c.served, span), last: or(time)(c.last), week: or(time)(c.week),
    order_last: c.order_last === undefined ? null : or(time)(c.order_last),
    saved: { left: or(size)(c.saved.left), kind: oneOf([null, "fable", "weekly"])(c.saved.kind), until: or(time)(c.saved.until), used: or(time)(c.saved.used), checked: or(time)(c.saved.checked) } });
  const barsOf = (b) => { const starts = list(b.starts, time), row = (v) => { const r = list(v, size); return r.length === starts.length ? r : bad(); };
    return { at: time(b.at), first: or(time)(b.first), starts, by: Object.fromEntries(Object.entries(b.by).map(([k, v]) => [word(k), { fam: family(row)(v.fam), limits: or(row)(v.limits) }])) }; };
  const listOf = (l) => ({ at: time(l.at), rows: list(l.rows, (r) => ({ title: str(r.title), where: or(str)(r.where), copy: or((c) => ({ value: str(c.value), kind: oneOf(["thread", "session"])(c.kind) }))(r.copy),
    tokens: size(r.tokens), requests: size(r.requests), fam: family(size)(r.fam), from: or(time)(r.from), to: or(time)(r.to), on: list(r.on, word) })) });
  /** A copy of the answer with only what this page draws; null when any of it is missing or not a value it can have, so a half
   * answer never reaches the page. */
  function usable(a) {
    try {
      const rule = oneOf([null, "reset", "split", "no-clock", "off"]);
      return { at: time(a.at), failed: list(a.failed, word), accounts: or((all) => list(all, cardOf))(a.accounts), plan_at: or(time)(a.plan_at), empty_at: or(time)(a.empty_at), since: or(time)(a.since), served_at: or(time)(a.served_at), loose: list(a.loose, span), loose_last: or(time)(a.loose_last),
        order: or((o) => ({ at: time(o.at), state: oneOf(Object.keys(STATES))(o.state), off: flag(o.off), rule: rule(o.rule), when: rule(o.when), fable: or(word)(o.fable), other: or(word)(o.other), since: or(time)(o.since), notice: or(word)(o.notice), ...(o.held ? { held: "unknown" } : {}) }))(a.order),
        off: list(a.off, span), lost: or(size)(a.lost),
        log: list(a.log, (e) => ({ t: time(e.t), kind: oneOf(["Order", "Reset", "Other"])(e.kind), sum: word(e.sum), res: oneOf(["ok", "wait", "bad"])(e.res), actor: or(word)(e.actor), op: or(word)(e.op),
          steps: list(e.steps, (s) => ({ t: time(s.t), k: word(s.k), d: word(s.d), bad: s.bad === true })) })),
        bars: some(a.bars, Object.keys(SPANS), barsOf), threads: some(a.threads || {}, ["3h", "24h"], listOf), projects: some(a.projects || {}, ["week", "lastweek", "30d"], listOf) };
    } catch { return null; }
  }
  /** Parts the server has not read, because it has just started or could not, stay as they were in the answer before. */
  function filled(a, was) {
    if (!was) return a;
    const out = { ...a, bars: { ...was.bars, ...a.bars }, threads: { ...was.threads, ...a.threads }, projects: { ...was.projects, ...a.projects } };
    // Without the hub no request has an account, so they stay as they were read too.
    if (!a.accounts) for (const k of ["accounts", "order", "off", "log", "lost", "served_at", "loose", "loose_last"]) out[k] = was[k];
    if (a.plan_at === null && was.plan_at !== null && was.accounts) {
      // The plan of before only under an order the server draws one for (`drawn` in answer.ts); what was read stays in any case.
      const drawn = !!out.order && ["reset", "off"].includes(out.order.rule), keys = ["left", "reset", "read_at", "fable", "fable_until", "past", "back", ...(drawn ? ["line", "plan"] : [])];
      out.plan_at = was.plan_at;
      out.empty_at = drawn ? was.empty_at : null;
      out.accounts = out.accounts.map((c) => { const w = was.accounts.find((x) => x.key === c.key); return !w || c.gone ? c : { ...c, ...Object.fromEntries(keys.map((k) => [k, w[k]])) }; });
    }
    if (a.served_at === null && was.served_at !== null && was.accounts) {
      for (const k of ["served_at", "loose", "loose_last"]) out[k] = was[k];
      out.accounts = out.accounts.map((c) => { const { served, last, order_last } = was.accounts.find((x) => x.key === c.key) || c; return { ...c, served, last, order_last }; });
    }
    if (a.since === null) out.since = was.since;
    return out;
  }
  /** Nothing known yet. */
  const blank = (at) => ({ at, blank: true, failed: [], accounts: null, plan_at: null, empty_at: null, since: null, served_at: null, loose: [], loose_last: null, order: null, off: [], log: [], lost: 0, bars: {}, threads: {}, projects: {} });
  root.TLRoute = { status, facts, reason, said, valueAt, cut, servedAt, moments, nobody, shutUntil, noPlan, grid, bars, nice, range, orderWords, after, question, usable, filled, blank, holds, clock, about, soonish, tok, pct };
  if (typeof document === "undefined" || !document.body || document.body.dataset.page !== "routing") return;

  // ---------- the page ----------
  const $ = (id) => document.getElementById(id);
  const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const KEPT = "tokenlayer.route.1", CHANGED = "tokenlayer.route.changed", EASE = "cubic-bezier(0.23, 1, 0.32, 1)";
  const icon = (d, w = 1.6) => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const ICON = { open: icon('<path d="m3.5 6 4.5 4.5L12.500 6"/>'), clock: icon('<circle cx="8" cy="8" r="6"/><path d="M8 4.6V8l2.2 1.4"/>'), check: icon('<path d="m3.5 8.5 3 3 6-7"/>', 1.7),
    copy: icon('<rect x="5.5" y="5.5" width="8" height="8" rx="1.8"/><path d="M10.5 3.2V3c0-.8-.6-1.5-1.5-1.5H4C3.2 1.5 2.5 2.2 2.5 3v5c0 .9.7 1.5 1.5 1.5h.2"/>', 1.5) };
  const put = (node, words) => { if (node.textContent !== words) node.textContent = words; };
  // The one fact that comes before both cards. It stands over them only while it holds.
  const shut = document.createElement("p");
  shut.id = "shut";
  shut.className = "card";
  shut.hidden = true;
  $("route").prepend(shut);
  const noClaude = (until) => `No Claude until ${soonish(answer, until, now)}`;
  /** One line in any font: words wider than the strip get smaller, never a second line. */
  function fit() {
    shut.style.fontSize = "";
    if (shut.hidden) return;
    const words = document.createRange(), s = getComputedStyle(shut), room = shut.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
    words.selectNodeContents(shut);
    const wide = words.getBoundingClientRect().width;
    if (wide > room) shut.style.fontSize = Math.floor(parseFloat(s.fontSize) * room / wide * 10) / 10 + "px";
  }
  const csrf = () => document.querySelector('meta[name="csrf-token"]').content;
  const post = (path, body, signal) => fetch(path, { method: "POST", credentials: "same-origin", cache: "no-store", signal, headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf() }, body: JSON.stringify(body) });
  const asked = new URLSearchParams(location.search).get("span");
  // `now` is this clock's time. `mode` is "plan" or a span of bars, `v` those bars. `missed`: the last question got no new answer.
  // `raw` is the answer as it came, `answer` what is drawn of it (`after`).
  let raw = null, answer = null, now = 0, mode = Object.hasOwn(SPANS, asked) ? asked : "plan", v = null, missed = false;
  const cards = () => [...document.querySelectorAll("#cards .pool")], own = (el) => answer.accounts.find((c) => c.key === el.dataset.p);
  const from = () => mode === "plan" ? now - BACK : v.t[0], to = () => mode === "plan" ? now + AHEAD : v.t[v.t.length - 1];
  /** Bars are all of one width, also over a clock change: a time stands in its own bar. */
  function share(t) {
    if (mode === "plan") return (t - from()) / (BACK + AHEAD);
    const i = holding(t);
    return (i + Math.min(1, Math.max(0, (t - v.t[i]) / (v.t[i + 1] - v.t[i])))) / (v.t.length - 1);
  }
  const holding = (t) => { let i = 0; while (i < v.t.length - 2 && v.t[i + 1] <= t) i++; return i; };

  // ---------- a card ----------
  function build(c) {
    const el = document.createElement("article"), id = "acc-" + c.key;
    el.className = "card pool";
    el.dataset.p = c.key;
    el.innerHTML = `<div class="facts"><div class="title"><i class="turn"></i><h2 id="h-${esc(id)}">${esc(c.name)}</h2><button type="button" class="accts" aria-expanded="false" aria-controls="${esc(id)}" aria-label="About ${esc(c.name)}">${ICON.open}</button></div>` +
      '<p class="left"><b></b><span></span></p><p class="note"><b></b> <span class="quiet"></span></p><p class="fable" hidden><i class="sw k-fable"></i><span></span></p></div>' +
      `<div class="pop" id="${esc(id)}"><ul></ul></div>` + // right after its button, so Tab goes from one into the other
      `<div class="chartcol"><ul class="key" hidden></ul><div class="plot" tabindex="0" role="slider" aria-label="${esc(c.name)} over time" aria-valuemin="0" aria-valuemax="100"><svg aria-hidden="true"></svg></div></div>`;
    el.setAttribute("aria-labelledby", "h-" + id);
    el.querySelector(".pop").append(mail(c));
    wire(el);
    return el;
  }
  function fill(el) {
    const c = own(el), f = facts({ ...answer, plan_lost: missed || answer.failed.includes("plan") }, c, now), [big, unit] = el.querySelector(".left").children, [strong, rest] = el.querySelector(".note").children, fable = el.querySelector(".fable");
    el.classList.toggle("waits", !f.on);
    el.classList.toggle("gone", !!c.gone);
    big.classList.toggle("none", f.none);
    big.classList.toggle("old", f.old);
    put(big, f.big);
    put(unit, f.unit);
    put(strong, f.strong);
    put(rest, f.rest);
    fable.hidden = !f.fable;
    put(fable.lastElementChild, f.fable);
    about_(el, c);
    if (!c.gone) draw(el, c, f);
  }
  /** The panel behind the name: what stands on the card as a word stands here in full. */
  function about_(el, c) {
    const s = c.saved, kind = s.kind === "fable" ? " for Fable" : "", rows = [["New work", c.serves === null ? "Not known" : c.serves === "all" ? "Every model" : c.serves === "none" ? "None now" : c.serves.join(", ")],
      ["Week ends", c.reset === null ? "Not known" : clock(c.reset, now)], ["Saved resets", s.left === null ? "Not known" : s.left + kind, [s.used !== null && `used ${clock(s.used, now)}`, s.until !== null && s.left > 0 && `use by ${date(s.until)}`].filter(Boolean).join(", ")],
      ["Last read", c.read_at === null ? "No reading" : clock(c.read_at, now)]];
    const html = rows.map(([k, val, more]) => `<li><span class="sub">${k}</span><span class="amount">${esc(val)}</span>${more ? `<span class="sub end">${esc(more)}</span>` : ""}</li>`).join(""), ul = el.querySelector(".pop ul");
    if (ul.dataset.html !== html) { ul.innerHTML = html; ul.dataset.html = html; }
    el.querySelector(".mail").hidden = !c.handle;
  }
  /** The sign-in address, only after a deliberate press. It lives in this one element and goes when the panel closes. */
  function mail(c) {
    const row = document.createElement("span"), value = document.createElement("span"), button = document.createElement("button");
    let ask = null;
    row.className = "mail";
    button.type = "button";
    row.append(value, button);
    const say = (words, label, open) => { put(value, words); put(button, label); button.setAttribute("aria-expanded", String(open)); };
    const hide = () => { if (ask) ask.abort(); ask = null; button.removeAttribute("aria-busy"); say("", "Show email", false); };
    hide();
    row.addEventListener("shut", hide);
    button.addEventListener("click", async () => {
      if (ask || value.textContent.includes("@")) return hide();
      const mine = ask = new AbortController(), now_ = answer.accounts.find((x) => x.key === c.key);
      button.setAttribute("aria-busy", "true");
      let email = null;
      try {
        const r = await post("/api/identity", { provider: "claude", handle: now_ && now_.handle }, mine.signal), body = r.ok ? await r.json() : null;
        if (body && body.status === "available" && typeof body.email === "string") email = body.email;
      } catch { /* said below */ }
      if (ask !== mine) return; // hidden, or its panel closed, while it was read
      ask = null;
      button.removeAttribute("aria-busy");
      if (email) say(email, "Hide", true); else say("No reading", "Show email", false);
    });
    return row;
  }

  // ---------- the chart ----------
  const FOOT = 22, pen = document.createElement("canvas").getContext("2d"); // the pen only measures words
  function geo(plot) {
    const w = plot.clientWidth, h = plot.firstElementChild.clientHeight, x0 = parseFloat(getComputedStyle(plot).getPropertyValue("--gut")) || 0, base = h - FOOT;
    const top = mode === "plan" || !x0 ? 24 : 8; // the plan's words stand above it, and on a phone the scale does
    return { w, h, x0, top, base, x: (t) => x0 + share(t) * (w - x0), y: (n, cap) => base - n / cap * (base - top) };
  }
  function measure(plot) {
    const font = getComputedStyle(plot);
    return (words, face = "500 13px") => { pen.font = `${face} ${font.fontFamily}`; return pen.measureText(words).width + words.length * (parseFloat(font.letterSpacing) || 0) + 3; };
  }
  function draw(el, c, f) {
    const plot = el.querySelector(".plot"), key = el.querySelector(".key"), plan = mode === "plan";
    key.hidden = plan;
    el.classList.toggle("counts", !plan);
    if (!plan) legend(key, c);
    const g = geo(plot), wide = measure(plot);
    let s = "";
    for (const t of midnights(from(), to())) if (t > from() && t < to() && (mode !== "30d" || wd(t) === "Mon")) s += `<path class="grid" d="M${g.x(t).toFixed(1)} ${g.top}V${g.base}"/>`;
    s += `<path class="grid" d="M${g.x0} ${g.top}H${g.w}"/><path class="edge" d="M${g.x0} ${g.base}H${g.w}"/>`;
    plot.firstElementChild.innerHTML = plan ? planned(c, g, wide, s) : barred(c, g, wide, s);
    if (hand === null) {
      const known = c.left !== null;
      if (known) plot.setAttribute("aria-valuenow", Math.round(c.left)); else plot.removeAttribute("aria-valuenow");
      plot.setAttribute("aria-valuetext", [f.big, f.unit].join(" ").trim() + ", " + [f.strong, f.rest].filter(Boolean).join(" ") +
        (plan ? moments(answer, c, now).map((m) => `, ${m.words.toLowerCase()} ${soonish(answer, m.t, now)}`).join("") : `, ${key.textContent.trim()}`));
    }
  }
  function planned(c, g, wide, axis) {
    const phone = !g.x0, nx = Math.round(g.x(now)) + 0.5, end = to(), start = from(), id = "g-" + c.key;
    const path = (pts) => pts.map(([t, n], i) => `${i ? "L" : "M"}${g.x(t).toFixed(1)} ${g.y(n, 100).toFixed(1)}`).join("");
    const area = (pts) => `${path(pts)}L${g.x(pts[pts.length - 1][0]).toFixed(1)} ${g.base}L${g.x(pts[0][0]).toFixed(1)} ${g.base}Z`;
    axis = `<defs><linearGradient id="${id}" x1="0" x2="0" y1="${g.top}" y2="${g.base}" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="var(--accent)" stop-opacity=".26"/><stop offset="1" stop-color="var(--accent)" stop-opacity=".04"/></linearGradient></defs>${axis}` +
      `<text class="y" x="${g.x0 - 9}" y="${g.top + 4}" text-anchor="end">100%</text><text class="y" x="${g.x0 - 9}" y="${g.base + 4}" text-anchor="end">0%</text><path class="today" d="M${nx} ${phone ? 6 : -16}V${phone ? g.base : g.h + 14}"/>`;
    const known = c.past.filter((q) => q.kind !== "unknown").map((q) => cut(q.pts, start, now)).filter((p) => p.length), ahead = cut(c.line, now, end), others = answer.accounts.filter((x) => x !== c).flatMap((x) => x.served);
    let s = "";
    // The whole line first, quiet: what is known of the number. Over it, brighter, where another account served, and in
    // colour where this one did, as the requests say. Where nobody is known to have served it stays quiet.
    for (const q of c.past) { const p = cut(q.pts, start, now); if (p.length > 1) s += `<path class="line ${q.kind === "unknown" ? "gap" : "none"}" d="${path(p)}"/>`; }
    const over = (spans, cls, shade) => { for (const [a, b] of spans) for (const pts of known) { const p = cut(pts, Math.max(a, start), Math.min(b, now)); if (p.length > 1) s += (shade ? `<path class="shade" d="${area(p)}" fill="url(#${id})"/>` : "") + `<path class="line ${cls}" d="${path(p)}"/>`; } };
    over(others, "rest", false);
    over(c.served, "own", true);
    if (ahead.length > 1) {
      s += `<path class="line next rest" d="${path(ahead)}"/>`;
      for (const [a, b] of c.plan) { const p = cut(c.line, Math.max(a, now), Math.min(b, end)); if (p.length > 1) s += `<path class="shade ahead" d="${area(p)}" fill="url(#${id})"/><path class="line under" d="${path(p)}"/><path class="line next" d="${path(p)}"/>`; }
    }
    for (const [a, b] of nobody(answer, end)) s += `<rect class="idle" x="${g.x(a).toFixed(1)}" y="${g.base - 1}" width="${(g.x(b) - g.x(a)).toFixed(1)}" height="2"/>`;
    // The words ahead: above the line when it comes back or takes over, below it when it stops. The first ones have the say:
    // one that finds no room beside them is not said here (the hand still says it).
    const taken = { true: [], false: [] }, left = Math.max(g.x0, nx + 7), free = (up, x, w) => x >= left - 0.5 && x + w <= g.w + 0.5 && !taken[up].some(([a, b]) => x < b + 12 && x + w > a - 12);
    const write = (m, forms, cls = "") => {
      for (const words of forms) {
        const w = wide(words), x = g.x(m.t), mid = Math.max(left, Math.min(x - w / 2, g.w - w)), spots = [mid, ...taken[m.up].flatMap(([a, b]) => [b + 13, a - 13 - w])].filter((p) => free(m.up, p, w) && x >= p - 40 && x <= p + w + 40);
        if (!spots.length) continue;
        const at = spots.sort((p, q) => Math.abs(p - mid) - Math.abs(q - mid))[0];
        taken[m.up].push([at, at + w]);
        s += `<text class="${cls}" x="${at.toFixed(1)}" y="${m.up ? 14 : g.base + 18}">${esc(words)}</text>`;
        return;
      }
    };
    // A gap that starts later is said first, at its place on the card that ends it. One that is there now stands over the cards.
    const gap = nobody(answer, end).find(([a, b]) => a > now && b < end);
    if (gap && c.plan.some(([a]) => Math.abs(a - gap[1]) < MIN)) write({ t: (gap[0] + gap[1]) / 2, up: false }, [noClaude(gap[1])], "act");
    for (const m of moments(answer, c, now)) {
      if (m.ring !== null) s += `<circle class="ring" cx="${g.x(m.t).toFixed(1)}" cy="${g.y(m.ring, 100).toFixed(1)}" r="4.5"/>`;
      write(m, [`${m.words} ${soonish(answer, m.t, now)}`, soonish(answer, m.t, now)], m.quiet ? "soft" : "");
    }
    const why = noPlan(answer), room = g.w - left;
    if (why) for (const words of [why, "No plan"]) if (wide(words, "400 13px") <= room) { s += `<text class="soft" x="${(left + (room - wide(words, "400 13px")) / 2).toFixed(1)}" y="${(g.top + g.base) / 2 + 5}">${esc(words)}</text>`; break; }
    if (answer.plan_at === null) s += `<rect class="wait${missed || answer.failed.includes("plan") ? " still" : ""}" x="${g.x0}" y="${g.top}" width="${g.w - g.x0}" height="${g.base - g.top}"/>`;
    if (c.left !== null) s += `<circle class="dot" cx="${g.x(now).toFixed(1)}" cy="${g.y(c.left, 100).toFixed(1)}" r="5"/>`;
    return `${axis}<g class="data">${s}</g>`;
  }
  function barred(c, g, wide, axis) {
    const own_ = v.cards[c.key], n = v.t.length - 1, step = (g.w - g.x0) / n, gap = step > 14 ? 4 : step > 7 ? 2 : 1, k = (g.base - g.top) / v.max, known = v.gap.some((x) => !x), top = known ? tok(v.max) : "";
    axis += g.x0 ? `<text class="y" x="${g.x0 - 9}" y="${g.top + 4}" text-anchor="end">${top}</text><text class="y" x="${g.x0 - 9}" y="${g.base + 4}" text-anchor="end">${known ? "0" : ""}</text>` : `<text class="y in" x="0" y="${g.top - 6}">${top}</text>`;
    let s = "";
    for (let i = 1, start = 0; i <= n; i++) {
      if (i < n && v.gap[i] === v.gap[start]) continue;
      const kind = v.gap[start], x = g.x0 + start * step, w = (i - start) * step, words = { lost: "Could not be read", none: "No records yet" }[kind];
      if (kind) s += `<rect class="${{ none: "unread", wait: "wait", lost: "wait still" }[kind]}" x="${x.toFixed(1)}" y="${g.top}" width="${w.toFixed(1)}" height="${g.base - g.top}"/>`;
      if (words && wide(words, "400 13px") + 20 < w) s += `<text class="soft" x="${(x + w / 2).toFixed(1)}" y="${(g.top + g.base) / 2 + 5}" text-anchor="middle">${words}</text>`;
      start = i;
    }
    for (let i = 0; i < n; i++) {
      const x = g.x0 + i * step + gap / 2, w = step - gap, live = KEYS.filter((f) => own_.fam[f][i] > 0);
      let y = g.base;
      live.forEach((f, j) => {
        const h = own_.fam[f][i] * k, r = j === live.length - 1 ? Math.min(2, w / 3, h) : 0;
        s += `<path class="part k-${f}" d="M${x.toFixed(2)} ${y.toFixed(2)}v${-(h - r).toFixed(2)}${r ? `q0 ${-r} ${r} ${-r}h${(w - 2 * r).toFixed(2)}q${r} 0 ${r} ${r}` : `h${w.toFixed(2)}`}v${(h - r).toFixed(2)}z"/>`;
        y -= h;
      });
      if (own_.limits[i]) s += `<path class="limit" d="M${(x + w / 2).toFixed(1)} ${g.base + 6}l4 7h-8z"/>`;
    }
    for (const [a, b] of offs()) { const x = g.x(Math.max(a, v.t[0])); s += `<rect class="off" x="${x.toFixed(1)}" y="${g.base + 1}" width="${Math.max(3, g.x(b) - x).toFixed(1)}" height="3"/>`; }
    if (known && !sum(total(own_).fam) && !v.gap.includes("lost")) s += `<text class="soft" x="${((g.x0 + g.w) / 2).toFixed(1)}" y="${(g.top + g.base) / 2 + 5}" text-anchor="middle">Nothing went through it</text>`;
    return `${axis}<g class="data">${s}</g>`;
  }
  const offs = () => answer.off.filter(([a, b]) => b > v.t[0] && a < v.t[v.t.length - 1]);
  function legend(key, c) {
    const { fam, limits } = total(v.cards[c.key]), n = sum(fam), b = answer.bars[mode], li = (inner, cls = "") => `<li${cls && ` class="${cls}"`}>${inner}</li>`;
    key.innerHTML = !b ? li(v.gap.includes("lost") ? "Could not be read" : "Reading…", "quiet") : li(`<b>${tok(n)}</b> tokens`) + [...FAMILIES].reverse().filter(([k]) => fam[k] > 0).map(([k, name]) => li(`<i class="sw k-${k}"></i>${name} <b>${tok(fam[k])}</b>`)).join("") +
      (limits ? li(`<svg class="tri" viewBox="0 0 8 7" aria-hidden="true"><path d="M4 0l4 7H0z"/></svg>${count(limits, "rate limit")}`) : "") + (offs().length ? li('<i class="sw strip"></i>Order off') : "") + (answer.failed.includes(mode) ? li(`Read ${clock(b.at, now)}`, "quiet") : "");
  }
  function ruler() {
    const box = $("days"), w = box.clientWidth, plan = mode === "plan", long = mode === "30d", days = plan ? 14 : mode === "48h" ? 2 : 7, small = w / days < 50, x = (t) => share(t) * w;
    $("route").classList.toggle("tight", small);
    const day = (cls, px, html, at) => { const d = document.createElement("span"); d.className = cls; d.style.left = px + "px"; d.innerHTML = html; d.at = at; return d; };
    const nights = midnights(from(), to()), name = (t) => w / days < 28 ? wd(t).slice(0, 2) : wd(t), today = day("d is-now" + (plan ? "" : " end"), plan ? x(now) : w, "Now");
    const row = long ? nights.filter((t) => wd(t) === "Mon" && t >= from() && t < to()).map((t) => day("d", x(t), date(t), t))
      : nights.slice(1).flatMap((t, i) => { const mid = (nights[i] + t) / 2; return mid <= from() || mid >= to() ? [] : [day("d", x(mid), `${name(mid)}${small ? "<br>" : " "}${dn(mid)}`, mid)]; });
    box.replaceChildren(today, ...row, $("at"));
    // A day that would reach over an end, or touch "Now", gives way.
    // On the plan it stands in for its own day alone: where it would reach over the next one too, it moves aside for it.
    const nx = x(now), half = today.offsetWidth / 2 + 4, mid = (d) => parseFloat(d.style.left);
    if (plan) {
      const own_ = row.findIndex((d) => ymd(d.at) === ymd(now)), [before, next] = [row[own_ - 1], row[own_ + 1]];
      const least = before ? mid(before) + before.offsetWidth / 2 + half : 0, most = next ? mid(next) - next.offsetWidth / 2 - half : w;
      if (own_ >= 0) row.splice(own_, 1)[0].remove();
      today.style.left = (least < most ? Math.min(most, Math.max(least, nx)) : (least + most) / 2) + "px";
    }
    for (const d of row) { const px = mid(d), o = d.offsetWidth / 2; if (px - o < -2 || px + o > w + 2 || (!plan && px + o > w - 2 * half)) d.remove(); }
    $("now-line").hidden = !plan;
    $("now-line").style.transform = `translateX(${box.offsetLeft + Math.round(nx)}px)`;
  }

  // ---------- the hand: one time, read on every card at once ----------
  let hand = null; // { t, p }: the time (of bars: where the bar begins), and the card it is read from
  let touch = null; // the finger that came down first on a chart: its id, where, and the way it went: "", "side" or "scroll"
  const parts = (fam) => `<ul>${[...FAMILIES].reverse().filter(([k]) => fam[k] > 0).map(([k, name]) => `<li><i class="sw k-${k}"></i><span>${name}</span><b>${tok(fam[k])}</b></li>`).join("")}</ul>`;
  /** A bar's readout: [the number, its families, the lines below]. */
  function barSaid(c, i) {
    const own_ = v.cards[c.key], fam = famAt(own_, i), n = sum(fam), hits = own_.limits[i];
    const more = [hits ? `${count(hits, "rate limit")} hit` : "", ...offs().filter(([a, b]) => a < v.t[i + 1] && b > v.t[i]).map(([a, b]) => `Order off ${clock(a, now)} to ${b >= now - MIN ? "now" : clock(b, now)}`)].filter(Boolean);
    return { big: v.gap[i] ? { wait: "Reading…", lost: "Could not be read", none: "No records yet" }[v.gap[i]] : n ? `${tok(n)} tokens` : "Nothing", fam: n ? fam : null, more };
  }
  function setHand(t, p) {
    const at = $("at"), across = $("hand-line"), was = hand, plan = mode === "plan";
    hand = t === null ? null : { t, p };
    for (const x of document.querySelectorAll("#cards .val, #cards .hand, #cards .meet")) x.remove();
    at.hidden = t === null;
    across.hidden = t === null || !plan;
    $("route").classList.toggle("reading", t !== null);
    const ds = [...document.querySelectorAll("#days .d")];
    if (t === null) {
      ds.forEach((d) => d.classList.remove("under"));
      if (was) cards().forEach(fill); // its words for a screen reader are the card's own again
      return;
    }
    const box = $("days"), w = box.clientWidth, i = plan ? 0 : holding(t), x = plan ? share(t) * w : (i + 0.5) / (v.t.length - 1) * w;
    // A time the forecast names is said as roundly here as on the card.
    const exact = !plan || t <= now || t >= to() ||!answer.accounts.some((c) => c.plan.flat().includes(t)) ? t : ahead(answer, t, now);
    at.textContent = plan ? `${wd(exact)} ${date(exact)}, ${hm(exact)}` : range(v, mode, i);
    const half = at.offsetWidth / 2, mid = Math.min(w - half, Math.max(half, x));
    at.style.left = mid + "px";
    // A day half under the label would read as another word. "Now" hangs from its right end over bars, the days from their middle.
    ds.map((d) => { const px = parseFloat(d.style.left), o = d.offsetWidth; return Math.abs((d.classList.contains("end") ? px - o / 2 : px) - mid) < half + o / 2 + 2; }).forEach((on, n) => ds[n].classList.toggle("under", on));
    across.style.transform = `translateX(${box.offsetLeft + Math.round(x)}px)`;
    for (const el of cards()) {
      const c = own(el), plot = el.querySelector(".plot"), g = geo(plot), val = document.createElement("div"), tick = document.createElement("div");
      if (c.gone) continue;
      let left, right, y = g.top + 4;
      val.className = "val";
      if (plan) {
        const [first, ...more] = said(answer, c, t, now), n = t === now ? c.left : t < now ? leftAt(c, t) : valueAt(c.line, t), px = g.x(t);
        val.innerHTML = esc(first) + more.map((m) => `<small>${esc(m)}</small>`).join("");
        tick.className = "hand";
        tick.style.transform = `translateX(${Math.round(px)}px)`;
        [left, right] = [px - 10, px + 10];
        if (n !== null) {
          const dot = document.createElement("div");
          y = g.y(n, 100);
          dot.className = "meet";
          dot.style.transform = `translate(${px}px, ${y}px)`;
          plot.append(dot);
        } else y = g.base;
      } else {
        const b = barSaid(c, i), step = (g.w - g.x0) / (v.t.length - 1), wide = Math.max(3, step), x0 = g.x0 + i * step;
        val.innerHTML = esc(b.big) + (b.fam ? parts(b.fam) : "") + b.more.map((m) => `<small>${esc(m)}</small>`).join("");
        tick.className = "hand band";
        tick.style.width = wide + "px";
        tick.style.transform = `translateX(${x0 + (step - wide) / 2}px)`;
        [left, right] = [x0 - 8, x0 + step + 8];
      }
      plot.append(tick, val);
      const bw = val.offsetWidth, bh = val.offsetHeight;
      val.style.left = Math.max(0, Math.min(g.w - bw, right + bw > g.w && left > g.w - right ? left - bw : right)) + "px"; // beside the hand where there is room, never off its card
      val.style.top = (plan ? Math.min(g.h - bh, Math.max(0, y - bh / 2)) : Math.min(y, g.h + 8 - bh)) + "px"; // a long list goes up over its own card's words, not down onto the next card
      if (c.key === p) plot.setAttribute("aria-valuetext", `${at.textContent}: ${[...val.childNodes].map((n) => n.nodeName === "UL" ? [...n.children].map((l) => `${l.children[1].textContent} ${l.lastElementChild.textContent}`).join(", ") : n.textContent).join(", ")}`);
    }
  }

  function wire(el) {
    const plot = el.querySelector(".plot"), pop = el.querySelector(".pop"), btn = el.querySelector(".accts"), p = el.dataset.p;
    const clamp = (t) => Math.min(to(), Math.max(from(), t));
    const read = (e) => {
      const g = geo(plot), px = e.clientX - plot.getBoundingClientRect().left, u = Math.min(1, Math.max(0, (px - g.x0) / (g.w - g.x0)));
      let t;
      if (mode === "plan") {
        const near = stops(own(el), now).filter((s) => s >= from() && s <= to()).map((s) => [Math.abs(g.x(s) - px), s]).sort((a, b) => a[0] - b[0])[0];
        t = near[0] < 7 ? near[1] : clamp(Math.round((from() + u * (BACK + AHEAD)) / (10 * MIN)) * 10 * MIN);
      } else t = v.t[Math.min(v.t.length - 2, Math.floor(u * (v.t.length - 1)))];
      if (!hand || hand.t !== t || hand.p !== p) setHand(t, p);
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
    plot.addEventListener("focus", () => { if (plot.matches(":focus-visible") && hand === null) setHand(mode === "plan" ? now : v.t[v.t.length - 2], p); });
    // The plan: an hour a press, a day with Shift, Page Up and Page Down from moment to moment, Home back to now. Bars: one a
    // press, a day (of days: a week) with Shift or Page Up and Page Down, Home and End to the first and the last.
    plot.addEventListener("keydown", (e) => {
      let go;
      if (mode === "plan") {
        const t = hand ? hand.t : now, s = stops(own(el), now), step = e.shiftKey ? DAY : H;
        go = { ArrowLeft: t - step, ArrowDown: t - step, ArrowRight: t + step, ArrowUp: t + step, Home: now, End: to(), PageDown: s.find((x) => x > t) ?? t, PageUp: [...s].reverse().find((x) => x < t) ?? t }[e.key];
      } else {
        const last = v.t.length - 2, i = hand ? holding(hand.t) : last, day = { "48h": 24, "7d": 4, "30d": 7 }[mode], step = e.shiftKey ? day : 1;
        const to_ = { ArrowLeft: i - step, ArrowDown: i - step, ArrowRight: i + step, ArrowUp: i + step, PageUp: i - day, PageDown: i + day, Home: 0, End: last }[e.key];
        go = to_ === undefined ? undefined : v.t[Math.min(last, Math.max(0, to_))];
      }
      if (e.key === "Escape") return setHand(null);
      if (go === undefined) return;
      e.preventDefault();
      setHand(clamp(go), p);
    });

    // The account's panel: a rest of the pointer, focus or a tap. The keyboard gets it at once.
    let timer = 0, pressed = "", pressing = false, quiet = false;
    const isOpen = () => pop.classList.contains("on"), ours = (n) => !!n && (btn.contains(n) || pop.contains(n));
    const show = (on, atOnce) => {
      clearTimeout(timer);
      pop.classList.toggle("at-once", !!atOnce);
      pop.classList.toggle("on", on);
      btn.setAttribute("aria-expanded", String(on));
      if (!on) pop.querySelector(".mail").dispatchEvent(new Event("shut"));
    };
    el.addEventListener("closepanel", () => show(false));
    const mouse = (fn) => (e) => { if (e.pointerType === "mouse") { clearTimeout(timer); fn(); } };
    btn.addEventListener("pointerenter", mouse(() => { timer = setTimeout(() => show(true), 120); }));
    btn.addEventListener("pointerleave", mouse(() => { timer = setTimeout(() => show(false), 160); }));
    pop.addEventListener("pointerenter", () => clearTimeout(timer));
    pop.addEventListener("pointerleave", mouse(() => { timer = setTimeout(() => show(false), 160); }));
    // Safari gives a pressed button no focus: a press inside the panel is not a reason to close it.
    pop.addEventListener("pointerdown", () => { pressing = true; setTimeout(() => { pressing = false; }); });
    btn.addEventListener("pointerdown", (e) => { pressed = e.pointerType; });
    btn.addEventListener("click", (e) => { show(e.detail > 0 && pressed === "mouse" ? true : !isOpen(), e.detail === 0); });
    btn.addEventListener("focus", () => { if (!quiet && btn.matches(":focus-visible")) show(true, true); });
    el.addEventListener("focusout", (e) => {
      // The browser window going to the back keeps the focus where it was, so it closes nothing.
      if (ours(e.target) && !ours(e.relatedTarget) && !pressing && document.activeElement !== e.target) show(false, true);
    });
    el.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !ours(e.target) || !isOpen()) return;
      quiet = true;
      btn.focus({ preventScroll: true });
      quiet = false;
      show(false, true);
    });
  }
  document.addEventListener("pointerdown", (e) => {
    if (touch && e.pointerType === "touch" && e.pointerId !== touch.id && !e.isPrimary) return; // a second finger while the first one reads
    if (!e.target.closest(".plot") && hand) setHand(null);
    for (const el of cards()) if (!el.contains(e.target) || !e.target.closest(".accts, .pop")) el.dispatchEvent(new Event("closepanel"));
    if (!e.target.closest("#who .row")) unread();
  });

  // ---------- the order ----------
  let writing = false, wrong = "", change = null; // the last change made here, until the hub was read after it (`after`)
  function order() {
    const o = answer.order, w = o && orderWords(o, now), state = $("state"), power = $("power");
    $("order").hidden = false;
    put($("order-h"), w ? w.name : "Order of the accounts");
    state.className = "state " + (writing ? "busy" : w ? w.tone : "off");
    put(state.lastElementChild, writing ? "Changing" : w ? w.state : missed || answer.failed.includes("order") ? "No reading" : "Reading…");
    put($("since"), writing ? "waiting for the hub to read it back" : !w ? "" : old(o.at, now) && o.state !== "changing" && !o.held ? `read ${clock(o.at, now)}` : w.since);
    power.hidden = !w || !w.press;
    put(power, w ? w.press : "");
    power.setAttribute("aria-disabled", String(writing));
    power.setAttribute("aria-busy", String(writing));
    const notice = (!writing && o && o.notice) || "";
    $("notice").hidden = !notice;
    put($("notice"), notice);
    $("power-error").hidden = !wrong;
    put($("power-error"), wrong);
    if (dialog.open && !offered()) dialog.close();
  }
  const dialog = $("ask"), go = $("go");
  /** Whether the order still offers what the open question asks for. */
  const offered = () => !!answer.order && orderWords(answer.order, now).press === go.textContent;
  $("power").addEventListener("click", () => {
    if (writing || !answer.order) return;
    const o = answer.order, { press } = orderWords(o, now);
    go.value = o.off ? "partition" : "off";
    put(go, press);
    put($("ask-h"), o.off ? "Turn this order on?" : "Turn this order off?");
    put($("ask-p"), question(o));
    dialog.showModal();
  });
  dialog.addEventListener("close", () => $("power").focus());
  dialog.addEventListener("submit", async (e) => {
    if (e.submitter !== go) return;
    e.preventDefault();
    const mode_ = go.value;
    dialog.close();
    if (writing || !offered()) return;
    if (passed(raw, marked())) return back(); // switched in another tab since this page was drawn
    writing = true;
    wrong = "";
    order();
    let at = NaN, applied = null;
    try {
      const r = await post("/api/fable-split", { mode: mode_ });
      at = Number(r.headers.get("X-Tokenlayer-At") ?? NaN);
      if (!r.ok) throw Error("HTTP " + r.status);
      ({ applied } = await r.json());
    } catch { wrong = "Could not confirm the change. Check the order before trying again."; }
    // Without the server's time it is over now by this Mac's clock (`mine`), until the next answer says how far that one is off (`get`).
    const mine = Date.now();
    change = { at: at > 0 ? at : Math.max(mine, raw.order ? raw.order.at + 1 : 0), mine: at > 0 ? null : mine, to: mode_, applied };
    mark(change.at);
    try { localStorage.removeItem(KEPT); } catch { /* No store: nothing of before is kept there. */ }
    // Until the hub was read once more after the change, the card does not say what it was before it. A hidden page waits.
    while (document.hidden) await new Promise((seen) => document.addEventListener("visibilitychange", seen, { once: true }));
    await ask(true);
    while (running) await asking;
    writing = false;
    show(raw);
  });

  // ---------- who uses it ----------
  const WIN = { threads: [["3h", "3h"], ["24h", "24h"]], projects: [["week", "This week"], ["lastweek", "Last week"], ["30d", "30d"]] };
  const NONE = { "3h": "No Claude request in the last 3 hours", "24h": "No Claude request in the last 24 hours", week: "No Claude request this week", lastweek: "No Claude request last week", "30d": "No Claude request in the last 30 days" };
  const use = { who: "threads", threads: "3h", projects: "week", open: false }, SHOWN = 5;
  // The address says what is listed, so a link can: the live hub half of Spend leads here.
  const linked = new URLSearchParams(location.search).get("uses");
  for (const [who, wins] of Object.entries(WIN)) if (wins.some(([k]) => k === linked)) { use.who = who; use[who] = linked; }
  const used = () => { const win = use[use.who], l = answer[use.who][win]; return l && holds(win, l.at, now) ? l : undefined; };
  /** The projects of 30 days are a large read: the server is only asked for them while they are on the page. */
  const long = () => use.who === "projects" && use.projects === "30d";
  function people() {
    const box = $("who"), l = used(), win = use[use.who], lost = missed || answer.failed.includes(`${use.who} ${win}`), rows = l ? l.rows : [], shown = use.open ? rows : rows.slice(0, SHOWN), max = rows.length ? Math.max(1, ...rows.map((r) => r.tokens)) : 1;
    for (const b of box.querySelectorAll("#kind button")) b.setAttribute("aria-pressed", String(b.dataset.value === use.who));
    const seg = $("win"), html = WIN[use.who].map(([k, name]) => `<button type="button" data-value="${k}" aria-pressed="${k === win}">${name}</button>`).join("");
    if (seg.dataset.html !== html) { const at = [...seg.children].indexOf(document.activeElement); seg.innerHTML = html; seg.dataset.html = html; if (at >= 0) seg.children[at].focus({ preventScroll: true }); }
    const some_ = [...FAMILIES].reverse().filter(([k]) => shown.some((r) => (r.fam[k] || 0) / max > 0.002));
    let list_ = shown.map((r, i) => `<div class="row${r.where ? " two" : ""}" role="listitem" data-i="${i}"${r.copy ? "" : ' tabindex="0"'}><span class="name">${esc(r.title)}${r.where ? `<small>${esc(r.where)}</small>` : ""}</span>` +
      `<span class="track" aria-hidden="true">${[...FAMILIES].reverse().filter(([k]) => (r.fam[k] || 0) / max > 0.002).map(([k]) => `<i class="k-${k}" data-w="${((r.fam[k] || 0) / max * 100).toFixed(2)}"></i>`).join("")}</span><span class="n">${tok(r.tokens)}</span>` +
      `<span class="c">${r.copy ? `<button type="button" class="copy" data-copy="${esc(r.copy.value)}" aria-label="Copy the ${r.copy.kind} id" title="Copy the ${r.copy.kind} id">${ICON.copy}</button>` : ""}</span></div>`).join("");
    if (!l) list_ = lost ? '<p class="empty">Could not be read</p>' : `<div class="row"><span class="quiet">Reading…</span></div>` + `<div class="row"><span class="blank"></span></div>`.repeat(2);
    else if (!rows.length) list_ = `<p class="empty">${NONE[win]}</p>`;
    if (rows.length > SHOWN) list_ += `<button type="button" class="more" id="more" aria-expanded="${use.open}">${use.open ? "Show fewer" : `Show ${rows.length - SHOWN} more`}</button>`;
    const names = some_.map(([k, name]) => `<li><i class="sw k-${k}"></i>${name}</li>`).join("") + (l && (win === "30d" ? lost || now - l.at > 2 * MIN : lost && win !== "lastweek") ? `<li class="quiet">Read ${clock(l.at, now)}</li>` : "");
    if ($("names").dataset.html !== names) { $("names").innerHTML = names; $("names").dataset.html = names; }
    const node = $("list");
    if (node.dataset.html === list_) return;
    // The same place keeps the focus when the list is drawn anew.
    const a = document.activeElement, was = node.contains(a) ? a.id === "more" ? "#more" : `[data-i="${a.closest(".row").dataset.i}"]${a.matches(".copy") ? " .copy" : ""}` : "";
    unread();
    node.innerHTML = list_;
    node.dataset.html = list_;
    // The page's CSP refuses style attributes, so the widths go through the CSSOM.
    for (const i of node.querySelectorAll("[data-w]")) i.style.width = i.dataset.w + "%";
    if (was) (node.querySelector(was) || node.querySelector(".copy, .row[tabindex]") || node).focus({ preventScroll: true });
  }
  const press = (id, then) => $(id).addEventListener("click", (e) => { const b = e.target.closest("button"); if (b && b.getAttribute("aria-pressed") !== "true") { then(b.dataset.value); use.open = false; turned(); } });
  press("kind", (k) => { use.who = k; });
  press("win", (k) => { use[use.who] = k; });
  function turned() {
    const url = new URL(location.href), win = use[use.who];
    if (win === "3h") url.searchParams.delete("uses"); else url.searchParams.set("uses", win);
    history.replaceState(null, "", url);
    people();
    if (long()) void ask(false);
  }
  /** The readout of a row, under it, beside the pointer. */
  function unread() { const val = $("row-val"); val.hidden = true; for (const x of document.querySelectorAll("#who .row.on")) x.classList.remove("on"); }
  function readRow(el, px) {
    const val = $("row-val"), r = used() && used().rows[el.dataset.i];
    if (!r) return unread();
    if (!el.classList.contains("on")) {
      unread();
      el.classList.add("on");
      const span_ = r.from !== null && r.to !== null ? `${clock(r.from, now)} to ${clock(r.to, now)}` : "", on = r.on.length ? `on ${r.on.join(" and ")}` : "";
      val.innerHTML = `${tok(r.tokens)} tokens${parts(r.fam)}<small>${count(r.requests, "request").replace(/\d+/, (n) => Number(n).toLocaleString("en-US"))}${r.tokens ? `, ${pct((r.fam.fable || 0) / r.tokens * 100)} Fable` : ""}</small>${span_ || on ? `<small>${esc([span_, on].filter(Boolean).join(", "))}</small>` : ""}`;
      val.hidden = false;
    }
    const box = $("who");
    val.style.left = Math.max(8, Math.min(px, box.clientWidth - val.offsetWidth - 8)) + "px";
    val.style.top = el.offsetTop + $("list").offsetTop + el.offsetHeight + "px";
  }
  const rowOf = (e) => e.target.closest("#list .row[data-i]"), across = (e) => e.clientX - $("who").getBoundingClientRect().left + 14;
  $("list").addEventListener("pointermove", (e) => { if (e.pointerType !== "mouse") return; const el = rowOf(e); if (el) readRow(el, across(e)); else unread(); });
  $("list").addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") unread(); });
  $("list").addEventListener("focusin", (e) => { const el = rowOf(e); if (el && e.target.matches(":focus-visible")) readRow(el, el.querySelector(".track").offsetLeft + 24); });
  $("list").addEventListener("focusout", unread);
  $("list").addEventListener("keydown", (e) => { if (e.key === "Escape") unread(); });
  $("list").addEventListener("click", (e) => {
    if (e.target.closest("#more")) { use.open = !use.open; people(); return; }
    const c = e.target.closest(".copy"), el = rowOf(e);
    if (c) return copy(c);
    if (el && e.detail) readRow(el, 20);
  });
  async function copy(b) {
    try {
      await navigator.clipboard.writeText(b.dataset.copy);
      b.innerHTML = ICON.check;
      put($("copied"), "Copied");
    } catch {
      // No clipboard here: the id is shown, to be copied by hand.
      const id = document.createElement("span");
      id.className = "by-hand";
      id.textContent = b.dataset.copy;
      b.closest(".row, .did li").append(id);
      put($("copied"), "Couldn't copy. Copy it by hand.");
      const range_ = document.createRange();
      range_.selectNodeContents(id);
      getSelection().removeAllRanges();
      getSelection().addRange(range_);
      b.hidden = true;
      return;
    }
    setTimeout(() => { b.innerHTML = ICON.copy; put($("copied"), ""); }, 1200);
  }

  // ---------- changes ----------
  const view = { open: false, kind: "All", step: null }, RES = { ok: "", wait: "Waiting for the hub", bad: "Not confirmed" }, MOST = 12;
  const stampOf = (t) => when(t, now), idOf = (e) => `${e.t}|${e.op}|${e.sum}`;
  function changes() {
    const box = $("log"), all = answer.log.filter((e) => view.kind === "All" || e.kind === view.kind), first = answer.log[0], lost = answer.lost === null ? "The log could not be read." : answer.lost ? `${count(answer.lost, "line")} of the log could not be read.` : "";
    const res = (e) => RES[e.res] ? `<em class="${e.res}">${RES[e.res]}</em>` : "";
    let html;
    if (!view.open) html = `<button type="button" class="change closed" id="log-open" aria-expanded="false"${first || lost ? "" : " disabled"}><span class="when_"><b>Changes</b>${first ? ` <time>${stampOf(first.t)}</time>` : ""}</span><span class="what"><span>${first ? esc(first.sum) : lost || (answer.accounts ? "None on record" : "")}</span>${first ? res(first) : ""}${first || lost ? ICON.open : ""}</span></button>`;
    else html = `<div class="cap"><h2>Changes</h2><div class="seg" role="group" aria-label="Kind" id="log-kind">${[["All", "All"], ["Order", "Order"], ["Reset", "Resets"]].map(([k, name]) => `<button type="button" data-kind="${k}" aria-pressed="${k === view.kind}">${name}</button>`).join("")}</div><button type="button" class="more" id="log-shut">Close</button></div>` +
      (all.slice(0, MOST).map((e) => { const on = idOf(e) === view.step; return `<button type="button" class="change" data-e="${esc(idOf(e))}" aria-expanded="${on}"><time>${stampOf(e.t)}</time><span class="what"><span>${esc(e.sum)}</span>${res(e)}${ICON.open}</span></button>` + (on ? steps(e) : ""); }).join("") || '<p class="empty">None on record</p>') +
      `<p class="foot">Newest first, from the last 50 recorded steps. ${lost}</p>`;
    if (box.dataset.html === html) return;
    const a = document.activeElement, was = !box.contains(a) ? null : a.id ? "#" + a.id : a.dataset.e ? `[data-e="${CSS.escape(a.dataset.e)}"]` : a.dataset.kind ? `[data-kind="${a.dataset.kind}"]` : a.dataset.copy ? ".did .copy" : null;
    box.innerHTML = html;
    box.dataset.html = html;
    if (was) (box.querySelector(was) || box.querySelector("#log-open, #log-shut")).focus({ preventScroll: true });
  }
  const steps = (e) => `<ol class="did">${e.steps.map((s) => `<li${s.bad ? ' class="bad"' : ""}><time>${hm(s.t)}</time><span>${esc(s.k)}</span><span>${esc(s.d)}</span></li>`).join("")}${e.actor ? `<li><span></span><span>By</span><span>${esc(e.actor)}</span></li>` : ""}` +
    `${e.op ? `<li><span></span><span>Id</span><span class="op"><span>${esc(e.op)}</span> <button type="button" class="copy" data-copy="${esc(e.op)}" aria-label="Copy the change's id" title="Copy the change's id">${ICON.copy}</button></span></li>` : ""}</ol>`;
  $("log").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.matches(".copy")) return void copy(b);
    if (b.id === "log-open" || b.id === "log-shut") { view.open = b.id === "log-open"; view.step = null; }
    else if (b.dataset.kind) { view.kind = b.dataset.kind; view.step = null; }
    else view.step = view.step === b.dataset.e ? null : b.dataset.e;
    changes();
    if (b.id) $(view.open ? "log-shut" : "log-open").focus({ preventScroll: true });
  });

  // ---------- draw and ask ----------
  /** Whether an answer's order is from before a switch in another tab, at `switched`. */
  const passed = (a, switched) => a.order && a.order.at < switched && (!change || change.at < switched);
  /** An account keeps its card, so an open panel, a revealed address and the focus outlive a new answer. */
  function show(got) {
    // A newer plan can still carry an order from before a switch in another tab.
    // A switch here has its own confirmation, applied below by after().
    const switched = marked(), stale = passed(got, switched);
    if (stale && raw?.order && raw.order.at >= switched) return false;
    // Keep the cards already on screen. Only the other tab knows what it asked for.
    if (stale && raw?.accounts) got = raw;
    raw = got;
    if (change && got.order && readBack(got.order, change)) change = null;
    if (change && writing) return !stale; // the cards wait for the read after the change
    const a = answer = after(got, stale ? { at: switched, to: "unknown", applied: null } : change);
    const box = $("cards"), old_ = new Map([...box.querySelectorAll(".pool[data-p]")].map((el) => [el.dataset.p, el]));
    const next = (a.accounts || []).map((c) => { const el = old_.get(c.key), same = el && el.querySelector("h2").textContent === c.name; if (same) old_.delete(c.key); return same ? el : build(c); });
    for (const el of old_.values()) el.dispatchEvent(new Event("closepanel"));
    if (a.accounts) {
      if ([...box.children].some((el, i) => el !== next[i]) || box.children.length !== next.length) {
        const held = next.findIndex((el) => el.contains(document.activeElement));
        for (const el of [...box.children]) if (!next.includes(el)) el.remove();
        next.forEach((el, i) => { if (i < held) next[held].before(el); else if (i !== held) box.append(el); });
      }
      if (!next.length) box.innerHTML = '<p class="card pool nothing">The hub has no Claude account.</p>';
    }
    tell();
    return !stale;
  }
  /** No account is known yet: where two will stand, or that the hub did not say. */
  function empty() {
    const lost = missed || answer.failed.includes("order"), html = `<article class="card pool blank_"><div class="facts"><p class="left"><b class="none">${lost ? "No reading" : ""}</b></p><p class="note"><span class="quiet">${lost ? "The hub did not answer" : ""}</span></p></div><div class="plot"></div></article>`;
    if (!answer.accounts && $("cards").dataset.html !== html) { $("cards").innerHTML = lost ? html : html + html; $("cards").dataset.html = html; }
    if (answer.accounts) delete $("cards").dataset.html;
    $("route").classList.toggle("bare", !answer.accounts && lost); // no chart stands below the days then
  }
  /** Puts the page at this clock's time: for a new answer, for a minute gone by without one, and for another span. */
  function tell() {
    const held = hand, end = held && (mode === "plan" ? held.t === now : held.t === v.t[v.t.length - 2]);
    now = Math.max(answer.at, Date.now());
    v = mode === "plan" ? null : bars(answer, mode, now, missed);
    ruler();
    for (const b of $("span").children) b.setAttribute("aria-pressed", String(b.dataset.value === mode));
    empty();
    const until = shutUntil(answer, now);
    shut.hidden = until === null;
    put(shut, until === null ? "" : noClaude(until));
    fit();
    if (answer.accounts) cards().forEach(fill);
    order();
    people();
    changes();
    if (held) setHand(end ? mode === "plan" ? now : v.t[v.t.length - 2] : mode === "plan" ? Math.max(from(), held.t) : v.t[holding(held.t)], held.p);
    stamp();
  }
  /** What the cards show could not be read again: what is left, who serves, or the bars on the page. */
  const failing = () => ["plan", "order", mode === "plan" ? "served" : mode].filter((x) => answer.failed.includes(x));
  /** When the older of the two numbers on the cards was read: what is left, and who serves. Bars and past have a slower pace
   * of their own, so their time counts only once they could not be read again. */
  const readAt = () => {
    const slow = !failing().includes(mode === "plan" ? "served" : mode) ? null : mode === "plan" ? answer.served_at : answer.bars[mode] ? answer.bars[mode].at : null;
    const all = [answer.plan_at, answer.order && answer.order.at, slow].filter((t) => t !== null);
    return all.length ? Math.min(...all) : null;
  };
  /** "Updated 17:00", with the clock mark when the numbers on screen could not be renewed. */
  function stamp() {
    const u = $("updated"), at = readAt(), late = missed || failing().length > 0 || (at !== null && now - at > LATE);
    u.classList.toggle("stale", late);
    u.innerHTML = (late ? ICON.clock : "") + esc(at === null ? (late ? "No reading" : "Reading…") : "Updated " + clock(at, now));
  }
  $("span").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b || b.dataset.value === mode) return;
    if (hand) setHand(null);
    mode = b.dataset.value;
    // The address keeps the span, so a reload or a saved link opens the same one.
    const url = new URL(location.href);
    if (mode === "plan") url.searchParams.delete("span"); else url.searchParams.set("span", mode);
    history.replaceState(null, "", url);
    tell();
    if (e.detail && !calm()) for (const x of document.querySelectorAll("#cards .data")) x.animate([{ opacity: 0.25 }, { opacity: 1 }], { duration: 180, easing: EASE });
  });

  /** Reads once. True while the server works on a newer answer than the one it gave. */
  async function get(force, mine, first = false) {
    const sent = Date.now(), r = await fetch("/api/routing-page" + (long() ? "?projects=30d" : ""), { cache: "no-store", signal: AbortSignal.timeout(20e3), headers: force ? { "X-Tokenlayer-Refresh": "1" } : {} });
    if (!r.ok) throw Error("HTTP " + r.status);
    // The question reached the server at `came` on its clock, and left here at `sent`: a change of before that, on the server's
    // clock. The way there counts as "before the change", so a read of before it is never taken for one after it.
    const came = Number(r.headers.get("X-Tokenlayer-At") ?? NaN);
    if (change && change.mine !== null && came > 0) {
      const was = change.at;
      change = { ...change, at: change.mine + came - sent, mine: null };
      mark(change.at, was);
    }
    const got = usable(await r.json()) || bad();
    // A late answer changes nothing: not when something was asked after it, and not when it is from before what is drawn.
    if (mine !== turn) return false;
    const more = r.headers.get("X-Tokenlayer-Pending") === "1";
    if (!raw.blank && got.at < raw.at) return more;
    const a = filled(got, raw), was = raw;
    missed = false;
    // Retry a held pre-switch reply once, then only while the server reports pending work.
    try { if (show(a) === false) return first || more; } catch (e) { show(was); throw e; }
    try {
      const other = kept(), { threads, projects, ...rest } = a; // another tab may have kept a newer one
      if (a.accounts && !change && a.order.at >= marked() && (!other || other.at <= a.at)) localStorage.setItem(KEPT, JSON.stringify(rest));
    } catch { /* A full or blocked store only costs the next page its head start. */ }
    return more;
  }
  // The server hands out what it has at once, however old, and works out the next behind it: come back for that one.
  const AGAIN = [250, 500, 1000, 2000, 4000, 8000];
  let turn = 0, askedAt = 0, running = false, asking = Promise.resolve();
  function ask(force) { return asking = asks(force); }
  /** A hidden page asks for nothing: not at its first load, and not between two tries. */
  async function asks(force) {
    if (document.hidden) return;
    const mine = ++turn;
    askedAt = Date.now();
    running = true;
    let failed = false;
    try {
      let more = await get(force, mine, true);
      for (const ms of AGAIN) {
        if (!more || mine !== turn) break;
        await new Promise((r) => setTimeout(r, ms));
        if (mine !== turn || document.hidden) break;
        more = await get(false, mine);
      }
    } catch { failed = true; }
    if (mine !== turn) return;
    running = false;
    if (missed === failed) return;
    missed = failed;
    tell();
  }
  const busy = (on) => $("refresh-now").setAttribute("aria-busy", String(on));
  /** The page's minute: its clock moves on, whether or not an answer comes. */
  const minute = () => {
    if (document.hidden) return;
    if (!running && Date.now() - askedAt >= 25e3) void ask(false); // first: no fault in drawing may stop the question
    tell();
  };
  /** Looked at again: the clock is put right, and an answer older than 15 seconds is asked for anew at once. After a switch
   * in another tab the order on the page is no longer known: it is taken back first, and the hub is read, however new the answer. */
  const back = () => {
    if (passed(raw, marked())) { show(raw); return void ask(true); }
    tell();
    if (!running && (answer.blank || Date.now() - answer.at > 15e3)) void ask(false);
  };
  /** The last change made in this browser, on the server's clock, beside the kept answer: another tab may still hold, and keep,
   * an answer of before it. `was`: the time this page had put there for the same change. A later one of another tab stays. */
  function marked() { try { return Number(localStorage.getItem(CHANGED)) || 0; } catch { return 0; } }
  function mark(at, was) { try { const t = marked(); if (t === was || t < at) localStorage.setItem(CHANGED, String(at)); } catch { /* No store: nothing is kept there either. */ } }
  /** The answer of the last visit, unless it is too old to help, from a clock that was wrong, or from before the last change. */
  function kept() {
    try {
      const a = usable(JSON.parse(localStorage.getItem(KEPT))), age = a && Date.now() - a.at;
      if (a && age < BACK && age > -LATE && (!a.order || a.order.at >= marked())) return a;
      localStorage.removeItem(KEPT);
    } catch { /* No store: the page starts without one. */ }
    return null;
  }

  // A copy that cannot be drawn after all costs only itself: the page still asks.
  try { show(kept() || blank(Date.now())); } catch { try { localStorage.removeItem(KEPT); } catch { /* No store. */ } show(blank(Date.now())); }
  let refreshing = 0;
  $("refresh-now").addEventListener("click", async () => { busy(++refreshing > 0); await ask(true); while (running) await asking; busy(--refreshing > 0); });
  let width = $("route").clientWidth;
  new ResizeObserver(() => {
    const w = $("route").clientWidth;
    if (w === width) return;
    width = w;
    tell();
  }).observe($("route"));
  setInterval(minute, 30e3); // who serves can change at any time: twice a minute, as the page before this one
  document.addEventListener("visibilitychange", () => { if (!document.hidden) back(); });
  root.addEventListener("pageshow", (e) => { if (e.persisted) back(); });
  busy(true);
  void ask(false).then(() => busy(refreshing > 0));
})(globalThis);
