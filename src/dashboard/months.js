// The month on a ruler of days, for a page that has gone back (limits.js, agents.js): "18" alone is not a day there. The
// first day shown says its month, and so does the first of each new month.
(function tokenlayerMonths(root) {
  "use strict";
  const fmt = (o) => { const f = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", ...o }); return (t) => f.format(t); };
  const dn = fmt({ day: "numeric" }), month = fmt({ month: "long" }), mon = (t) => month(t).slice(0, 3); // "Sep", where en-GB's own short form is "Sept"
  /** `row`: the days in their order, each with its time in `at`. A day that touches a month gives way. Where a month would
   * touch "Now", which lies between `a` and `b`, the next day says it. */
  root.TLMonths = function months(row, [a, b], small) {
    const kept = [];
    let said = "";
    for (const d of row.filter((x) => x.isConnected && x.at)) {
      const px = parseFloat(d.style.left), plain = d.innerHTML, left = () => px - d.offsetWidth / 2, right = () => px + d.offsetWidth / 2;
      const meets = () => kept.length > 0 && kept[kept.length - 1].right + 2 > left();
      if (mon(d.at) !== said) {
        d.innerHTML = small ? `${mon(d.at)}<br>${dn(d.at)}` : `${dn(d.at)} ${mon(d.at)}`;
        if (px < a ? right() > a : left() < b) d.innerHTML = plain;
        else {
          said = mon(d.at);
          d.classList.add("month");
          while (meets()) kept.pop().d.remove();
        }
      }
      if (meets()) d.remove(); else kept.push({ d, right: right() });
    }
  };
})(globalThis);
