// The free API credits under the cards of Usage limits: one row per running credit, soonest date first. It comes with
// GET /api/limits and is kept with it, but is checked on its own: a part that is not sound is left out and the cards stay.
// Bundled in front of limits.js (overview-source.ts), which calls `show` whenever it draws.
(function tokenlayerCredits(root) {
  "use strict";
  const DAY = 864e5, SOON = 2 * DAY;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const fmt = (o) => { const f = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hourCycle: "h23", ...o }); return (t) => f.format(t); };
  const hm = fmt({ hour: "2-digit", minute: "2-digit" }), wd = fmt({ weekday: "short" }), dn = fmt({ day: "numeric" }), month = fmt({ month: "long" });
  const day = (t) => `${wd(t)} ${dn(t)} ${month(t).slice(0, 3)}`;
  const money = (n) => (n > 0 && n < 1 ? "<$1" : "$" + Math.round(n).toLocaleString("en-US")); // as Spend

  const time = (v) => { const t = typeof v === "string" ? Date.parse(v) : v; if (!Number.isFinite(t)) throw TypeError(); return t; };
  const sum = (v) => { if (typeof v !== "number" || !(v >= 0) || v === Infinity) throw TypeError(); return v; };
  const word = (v) => { if (typeof v !== "string" || !v) throw TypeError(); return v; };
  /** A checked copy, from the server or from the browser's store. Null: there is no such part, or not a sound one. */
  function usable(a) {
    try {
      return { at: time(a.at), old: a.old === true, credits: a.credits.map((c) => ({ id: word(c.id), service: word(c.service), account: c.account === null ? null : word(c.account),
        usd: sum(c.usd), left: sum(c.left), loose: c.loose === true, expires: time(c.expires), since: time(c.since), before: sum(c.before),
        spent: c.spent.map((s) => ({ purpose: word(s.purpose), usd: sum(s.usd) })), ...(c.ends === undefined ? {} : { ends: c.ends === null ? null : time(c.ends) }),
        ...(c.state === "ended" || c.state === "missing" ? { state: c.state } : {}) })) };
    } catch { return null; }
  }
  /** "Sun 31 Jan" for one that ends at that midnight; in its last days the hour counts too. */
  const until = (t, now) => day(t - 1) + (t - now < 6 * DAY && hm(t) !== "00:00" ? ", " + hm(t) : "");
  // A row has one date: the credit's end, or the end of its key when that comes first. The other one is for the readout.
  const last = (c) => (typeof c.ends === "number" && c.ends < c.expires ? c.ends : c.expires);
  function dates(c, now) {
    const byKey = last(c) < c.expires, gone = !!c.state || (byKey && c.ends <= now); // `state`: no key of it works, whatever is known of a date
    return { gone, act: gone || (c.left > 0 && last(c) - now < SOON),
      words: c.state === "missing" ? "No key yet" : gone ? "Key ended" + (byKey ? " " + day(c.ends) : "") : "until " + until(last(c), now) + (byKey ? ", key" : ""),
      other: gone ? "Credit ends " + until(c.expires, now) : !("ends" in c) ? "" : c.ends === null ? "Key end unknown" : byKey ? "Credit ends " + until(c.expires, now) : "Key ends " + until(c.ends, now) };
  }
  root.TLCredits = { usable, show: () => {} };
  if (typeof document === "undefined" || !document.body || document.body.dataset.page !== "usage") return;

  // ---------- the page ----------
  const LABS = [[/openai/i, "codex"], [/anthropic|claude/i, "claude"], [/google|gemini/i, "antigravity"], [/xai|grok/i, "cursor"]];
  const labOf = (service) => (LABS.find(([name]) => name.test(service)) || ["", "other"])[1];
  const put = (node, words) => { if (node.textContent !== words) node.textContent = words; };
  const el = (tag, name, html) => { const e = document.createElement(tag); e.className = name; e.innerHTML = html; return e; };
  const inRow = matchMedia("(max-width: 1100px)"); // as in app.css: there the readout is a part of its row
  let part = null, seq = 0, shut = () => {}, shutAt = -Infinity; // closes the readout that is open; when the last one closed

  function build() {
    part = el("section", "card credits", '<div class="caption"><h2 id="h-credits">API credits</h2><p class="age"></p></div><div class="rows"><ul></ul></div>');
    part.id = "credits";
    part.setAttribute("aria-labelledby", "h-credits");
    document.getElementById("limits").after(part);
  }
  function row(c) {
    const id = "credit-" + ++seq, lab = labOf(c.service);
    const li = el("li", "", `<button type="button" class="credit" aria-expanded="false" aria-controls="${id}">` +
      `<span class="name">${root.TLMarks.markSvg(lab)}<span class="service"></span> <span class="account"></span></span> ` +
      '<span class="level" aria-hidden="true"><i></i></span> ' +
      '<span class="left"><span class="sign" aria-hidden="true"></span><span class="least sr-only"></span><b></b> <span class="of"></span></span> ' +
      `<span class="end"></span></button><div class="pop" id="${id}" role="group"><ul></ul><p></p></div>`);
    li.dataset.id = c.id;
    li.dataset.lab = lab;
    wire(li);
    return li;
  }
  function fill(li, c, now) {
    const q = (s) => li.querySelector(s), d = dates(c, now);
    put(q(".service"), c.service);
    put(q(".account"), c.account || "");
    q(".level i").style.width = Math.min(100, c.left / c.usd * 100) + "%";
    put(q(".sign"), c.loose ? "≥ " : "");
    put(q(".least"), c.loose ? "at least " : "");
    put(q(".left b"), money(c.left));
    put(q(".of"), "left of " + money(c.usd));
    put(q(".end"), d.words);
    q(".end").classList.toggle("act", d.act);
    li.classList.toggle("gone", d.gone);
    q(".pop").setAttribute("aria-label", [c.service, c.account, "spent"].filter(Boolean).join(" "));
    const spent = [...c.spent, ...(c.before > 0 ? [{ purpose: "Before the count", usd: c.before }] : [])];
    q(".pop ul").innerHTML = spent.map((s) => `<li><span class="name">${esc(s.purpose)}</span><span class="amount">${money(s.usd)}</span></li>`).join("");
    put(q(".pop p"), [d.other, c.spent.length ? "" : "Nothing spent", "Counted since " + day(c.since),
      c.loose ? `At least ${money(c.left)} is left: some requests were not measured and count at their highest price` : ""].filter(Boolean).join("\n"));
  }

  /** In the free column left of the rows, so that it covers none of them: under the title, or where the window ends first, over all of it. */
  function place(pop) {
    const rows = part.querySelector("ul").getBoundingClientRect(), h = pop.offsetHeight;
    const under = part.querySelector(".caption").getBoundingClientRect().bottom - 2, lowest = innerHeight - 8 - h;
    const top = under <= lowest ? under : Math.min(part.getBoundingClientRect().top + 6, lowest);
    pop.style.bottom = rows.bottom - top - h + "px";
  }
  /** As the accounts of a card: a rest of the pointer, focus or a tap opens it, and the keyboard gets it at once.
      Inside its row it makes the page longer, so there only a tap, a click or Enter opens and closes it. */
  function wire(li) {
    const btn = li.firstElementChild, pop = li.lastElementChild;
    let timer = 0, pressed = "", quiet = false, kept = false;
    const isOpen = () => pop.classList.contains("on");
    const show = (on, atOnce) => {
      clearTimeout(timer);
      if (on === isOpen()) return;
      kept = false;
      // From one row to the next there is no second wait and no second movement.
      if (inRow.matches) shut = () => {};
      else if (on) { shut(); atOnce = atOnce || performance.now() - shutAt < 300; shut = () => show(false, true); place(pop); }
      else { shut = () => {}; shutAt = performance.now(); }
      pop.classList.toggle("at-once", !!atOnce);
      pop.classList.toggle("on", on);
      btn.setAttribute("aria-expanded", String(on));
    };
    const mouse = (fn) => (e) => { if (e.pointerType === "mouse" && !inRow.matches) { clearTimeout(timer); fn(); } };
    li.addEventListener("pointerenter", mouse(() => { timer = setTimeout(() => show(true), performance.now() - shutAt < 300 || part.querySelector(".pop.on") ? 0 : 120); }));
    li.addEventListener("pointerleave", mouse(() => { timer = setTimeout(() => show(false), 160); }));
    btn.addEventListener("pointerdown", (e) => { pressed = e.pointerType; });
    btn.addEventListener("click", (e) => {
      // What the resting pointer opened, the first click keeps and the second one closes.
      const on = !isOpen() || (!inRow.matches && e.detail > 0 && pressed === "mouse" && !kept);
      show(on, e.detail === 0);
      kept = on;
    });
    btn.addEventListener("focus", () => { if (!quiet && !inRow.matches && btn.matches(":focus-visible")) show(true, true); });
    // The browser window going to the back keeps the focus where it was, so it closes nothing.
    btn.addEventListener("blur", () => { if (!inRow.matches && document.activeElement !== btn) show(false, true); });
    li.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !isOpen()) return;
      quiet = true;
      btn.focus({ preventScroll: true });
      quiet = false;
      show(false, true);
    });
  }
  document.addEventListener("pointerdown", (e) => { if (!e.target.closest(".credits li")) shut(); });
  inRow.addEventListener("change", () => {
    shut = () => {};
    for (const pop of document.querySelectorAll(".credits .pop.on")) { pop.classList.remove("on"); pop.previousElementSibling.setAttribute("aria-expanded", "false"); }
  });

  /** Draws the part, or takes it away. A credit keeps its row, so an open readout and the focus outlive a new answer. */
  root.TLCredits.show = (a, now, icon) => {
    const running = a ? a.credits.filter((c) => c.expires > now).sort((x, y) => last(x) - last(y) || x.expires - y.expires) : [];
    if (!running.length) { shut(); if (part) part.remove(); part = null; return; }
    if (!part) build();
    const rows = part.querySelector("ul"), had = new Map([...rows.children].map((li) => [li.dataset.id, li]));
    const next = running.map((c) => {
      const old = had.get(c.id), li = old && old.dataset.lab === labOf(c.service) ? old : row(c);
      if (li === old) had.delete(c.id);
      fill(li, c, now);
      return li;
    });
    // Every row keeps room for the longest of these words, so the amounts before them end in one column.
    const of = next.map((li) => li.querySelector(".of")), longest = of.map((e) => e.textContent).sort((x, y) => y.length - x.length)[0];
    for (const e of of) e.dataset.longest = longest;
    for (const li of had.values()) { if (li.querySelector(".pop.on")) shut(); li.remove(); }
    next.forEach((li, i) => { if (rows.children[i] !== li) rows.insertBefore(li, rows.children[i] || null); });
    part.querySelector(".age").innerHTML = a.old ? icon + esc("Read " + root.TLLimits.clock(a.at, now)) : "";
  };
})(globalThis);
