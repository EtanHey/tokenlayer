// The page frame every Tokenlayer page shares. Loaded in <head> without defer, so it runs before the first paint:
// - the sidebar's collapsed state is on <html> before anything is drawn, so a page change never animates the rail;
// - every page opens at its top, also on back/forward (no inherited scroll position while the data is still loading);
// - the old one-page anchors (/#controls, /#agents, /#spend) go to their own pages.
(function tokenlayerShell(root) {
  "use strict";
  const OLD = { "#controls": "/routing", "#agents": "/agents", "#spend": "/spend" };
  /** Where an old anchor link now lives, or null. */
  const moved = (path, hash) => (path === "/" && Object.hasOwn(OLD, hash) ? OLD[hash] : null);
  /** The old "#limits" anchor is cleaned from the address only on "/", where Usage limits lives. */
  const cleansLimits = (path, hash) => path === "/" && hash === "#limits";
  root.TLShell = { moved, cleansLimits };
  if (typeof document === "undefined" || !document.documentElement) return;

  const to = moved(location.pathname, location.hash);
  if (to) { location.replace(to); return; }
  // Only the fragment goes: the query is the prediction the reader chose, and overview.js has not read it yet.
  if (cleansLimits(location.pathname, location.hash)) history.replaceState(null, "", location.pathname + location.search);
  if ("scrollRestoration" in history) history.scrollRestoration = "manual";
  // A page restored from the back/forward cache keeps its old scroll; open it at the top like any other page.
  addEventListener("pageshow", (e) => { if (e.persisted) scrollTo(0, 0); });

  const html = document.documentElement;
  try { if (localStorage.getItem("tokenlayer.rail") === "1") html.classList.add("rail"); } catch {}
  document.addEventListener("DOMContentLoaded", () => {
    const rail = document.getElementById("rail-toggle");
    if (!rail) return;
    const sync = () => {
      const on = html.classList.contains("rail");
      rail.setAttribute("aria-expanded", String(!on));
      rail.setAttribute("aria-label", on ? "Expand the sidebar" : "Collapse the sidebar");
    };
    sync();
    rail.addEventListener("click", () => {
      // The width eases only when the person asks for it; on load the class is already there, so nothing moves.
      html.classList.add("rail-anim");
      const on = html.classList.toggle("rail");
      sync();
      try { localStorage.setItem("tokenlayer.rail", on ? "1" : "0"); } catch {}
    });
  });
})(globalThis);
