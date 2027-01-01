// The free API credits under the cards of Usage limits: one row per running credit, soonest end first. It comes with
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
        spent: c.spent.map((s) => ({ purpose: word(s.purpose), usd: sum(s.usd) })), ...(c.ends === undefined ? {} : { ends: c.ends === null ? null : time(c.ends) }) })) };
    } catch { return null; }
  }
  /** "Sun 31 Jan" for one that ends at that midnight; in its last days the hour counts too. */
  const until = (t, now) => day(t - 1) + (t - now < 6 * DAY && hm(t) !== "00:00" ? ", " + hm(t) : "");
  /** What a key's end says, and whether it is to be acted on within two days. */
  function keyWords(c, now) {
    if (!("ends" in c)) return null;
    if (c.ends === null) return { words: "Key end unknown", act: false };
    return { words: `Key ${c.ends <= now ? "ended" : "ends"} ${day(c.ends)}`, act: c.ends - now < SOON };
  }
  root.TLCredits = { usable, until, keyWords, money, show: () => {} };
  if (typeof document === "undefined" || !document.body || document.body.dataset.page !== "usage") return;

  // ---------- the page ----------
  const LABS = [[/openai/i, "codex"], [/anthropic|claude/i, "claude"], [/google|gemini/i, "antigravity"], [/xai|grok/i, "cursor"]];
  const labOf = (service) => (LABS.find(([name]) => name.test(service)) || ["", "other"])[1];
  const put = (node, words) => { if (node.textContent !== words) node.textContent = words; };
  const el = (tag, name, html) => { const e = document.createElement(tag); e.className = name; e.innerHTML = html; return e; };
  let part = null, seq = 0, shut = () => {}, shutAt = -Infinity; // closes the readout that is open; when the last one closed

  function build() {
    part = el("section", "card credits", '<div class="caption"><h2 id="h-credits">API credits</h2><p class="age"></p></div><ul></ul>');
    part.id = "credits";
    part.setAttribute("aria-labelledby", "h-credits");
    document.getElementById("limits").after(part);
  }
  function row(c) {
    const id = "credit-" + ++seq, lab = labOf(c.service);
    const li = el("li", "", `<button type="button" class="credit" aria-expanded="false" aria-controls="${id}">` +
      `<span class="name">${root.TLMarks.markSvg(lab)}<span class="service"></span> <span class="account"></span></span> ` +
      '<span class="level" aria-hidden="true"><i></i></span> <span class="left"><span></span><b></b><span></span></span> ' +
      `<span class="end"><span></span> <strong></strong></span></button><div class="pop" id="${id}" role="group"><ul></ul><p></p></div>`);
    li.dataset.id = c.id;
    li.dataset.lab = lab;
    wire(li);
    return li;
  }
  function fill(li, c, now) {
    const q = (s) => li.querySelector(s), [least, big, of] = q(".left").children, [end, key] = q(".end").children, k = keyWords(c, now);
    put(q(".service"), c.service);
    put(q(".account"), c.account || "");
    q(".level i").style.width = Math.min(100, c.left / c.usd * 100) + "%";
    put(least, c.loose ? "at least " : "");
    put(big, money(c.left));
    put(of, ` left of ${money(c.usd)}`);
    put(end, "until " + until(c.expires, now));
    end.className = c.left > 0 && c.expires - now < SOON ? "act" : "";
    put(key, k ? k.words : "");
    key.className = k && k.act ? "act" : "";
    q(".pop").setAttribute("aria-label", [c.service, c.account, "spent"].filter(Boolean).join(" "));
    const spent = [...c.spent, ...(c.before > 0 ? [{ purpose: "Before the count", usd: c.before }] : [])];
    q(".pop ul").innerHTML = spent.map((s) => `<li><span class="name">${esc(s.purpose)}</span><span class="amount">${money(s.usd)}</span></li>`).join("");
    put(q(".pop p"), `${c.spent.length ? "C" : "Nothing spent, c"}ounted since ${day(c.since)}` + (c.loose ? "\nSome requests were not measured and count at their highest price" : ""));
  }

  /** As the accounts of a card: a rest of the pointer, focus or a tap opens it, and the keyboard gets it at once. */
  function wire(li) {
    const btn = li.firstElementChild, pop = li.lastElementChild;
    let timer = 0, pressed = "", quiet = false;
    const isOpen = () => pop.classList.contains("on");
    const show = (on, atOnce) => {
      clearTimeout(timer);
      if (on === isOpen()) return;
      // From one row to the next there is no second wait and no second movement.
      if (on) { shut(); atOnce = atOnce || performance.now() - shutAt < 300; shut = () => show(false, true); } else { shut = () => {}; shutAt = performance.now(); }
      // It lies above its row, where the cards are: below is the end of the page.
      if (on) pop.classList.toggle("down", li.getBoundingClientRect().top < pop.offsetHeight + 8);
      pop.classList.toggle("at-once", !!atOnce);
      pop.classList.toggle("on", on);
      btn.setAttribute("aria-expanded", String(on));
    };
    const mouse = (fn) => (e) => { if (e.pointerType === "mouse") { clearTimeout(timer); fn(); } };
    li.addEventListener("pointerenter", mouse(() => { timer = setTimeout(() => show(true), performance.now() - shutAt < 300 || part.querySelector(".pop.on") ? 0 : 120); }));
    li.addEventListener("pointerleave", mouse(() => { timer = setTimeout(() => show(false), 160); }));
    btn.addEventListener("pointerdown", (e) => { pressed = e.pointerType; });
    btn.addEventListener("click", (e) => show(e.detail > 0 && pressed === "mouse" ? true : !isOpen(), e.detail === 0));
    btn.addEventListener("focus", () => { if (!quiet && btn.matches(":focus-visible")) show(true, true); });
    // The browser window going to the back keeps the focus where it was, so it closes nothing.
    btn.addEventListener("blur", () => { if (document.activeElement !== btn) show(false, true); });
    li.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !isOpen()) return;
      quiet = true;
      btn.focus({ preventScroll: true });
      quiet = false;
      show(false, true);
    });
  }
  document.addEventListener("pointerdown", (e) => { if (!e.target.closest(".credits li")) shut(); });

  /** Draws the part, or takes it away. A credit keeps its row, so an open readout and the focus outlive a new answer. */
  root.TLCredits.show = (a, now, icon) => {
    const running = a ? a.credits.filter((c) => c.expires > now).sort((x, y) => x.expires - y.expires) : [];
    if (!running.length) { shut(); if (part) part.remove(); part = null; return; }
    if (!part) build();
    const rows = part.querySelector("ul"), had = new Map([...rows.children].map((li) => [li.dataset.id, li]));
    const next = running.map((c) => {
      const old = had.get(c.id), li = old && old.dataset.lab === labOf(c.service) ? old : row(c);
      if (li === old) had.delete(c.id);
      fill(li, c, now);
      return li;
    });
    for (const li of had.values()) { if (li.querySelector(".pop.on")) shut(); li.remove(); }
    next.forEach((li, i) => { if (rows.children[i] !== li) rows.insertBefore(li, rows.children[i] || null); });
    part.querySelector(".age").innerHTML = a.old ? icon + esc("Read " + root.TLLimits.clock(a.at, now)) : "";
  };
})(globalThis);
