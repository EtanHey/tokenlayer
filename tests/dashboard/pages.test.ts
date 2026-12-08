import { overviewSource } from "../../src/dashboard/overview-source";
// V2-NAV: every sidebar item is a real page with its own URL, the Tokenlayer name goes home from every page, the
// old one-page anchors land on their pages, the pace control says it is a past window, and "Future usage" is gone.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { createHandler } from "../../src/dashboard/server";
import { page, PAGES, viewFor } from "../../src/dashboard/page";

const handler = createHandler({ logins: ["owner"], origin: "https://dash.test", secret: "fixture",
  hub: { observations: async () => [] } as any, ch: { queryJSON: async () => [] } as any, page });
const get = (path: string, login = "owner") =>
  handler(new Request("https://dash.test" + path, { headers: login ? { "Tailscale-User-Login": login } : {} }));
const current = (html: string) => [...html.matchAll(/<a href="([^"]+)"[^>]*aria-current="page"/g)].map((m) => m[1]);

test("each URL renders its own page, with its sidebar item marked", async () => {
  const want = { "/": ["usage", "Usage limits", "usage-view"], "/agents": ["agents", "Agents per Mac", "agents-view"],
    "/spend": ["spend", "Spend by project", "spend-view"], "/routing": ["routing", "Claude routing", "routing"] } as const;
  for (const [path, [view, heading, marker]] of Object.entries(want)) {
    const r = await get(path);
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Type")).toBe("text/html");
    expect(r.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
    const html = await r.text();
    expect(html).toContain(`<body data-page="${view}">`);
    expect(html).toContain(`<h1>${heading}</h1>`);
    expect(html).toContain(`id="${marker}"`);
    expect(current(html)).toEqual([path]);
    // The page carries only its own sections: one page never hides another inside it.
    for (const other of Object.values(want).filter(([v]) => v !== view)) expect(html).not.toContain(`id="${other[2]}"`);
  }
  // A trailing slash is forgiven; a deep link straight to a page needs no script to pick the view.
  expect(await (await get("/agents/")).text()).toContain('<body data-page="agents">');
});

test("the sidebar links are real URLs, and the Tokenlayer name and mark go home from every page", async () => {
  expect(PAGES.map((p) => p.path)).toEqual(["/", "/agents", "/spend", "/routing"]);
  for (const path of ["/", "/agents", "/spend", "/routing", "/nowhere"]) {
    const html = await (await get(path)).text();
    expect(html).toMatch(/<a class="brand" href="\/"[^>]*>.*<svg[^]*?<span class="label">Tokenlayer<\/span><\/a>/);
    const nav = html.slice(html.indexOf('<nav class="nav"'), html.indexOf("</nav>"));
    expect([...nav.matchAll(/href="([^"]+)"/g)].map((m) => m[1])).toEqual(["/", "/agents", "/spend", "/routing"]);
    expect(nav).not.toContain('href="#');
    expect(html).toMatch(/<script src="\/shell\.js\?v=[a-f0-9]{64}"><\/script>/); // in <head>, not deferred: it runs before the first paint
  }
});

test("an unknown path is a 404 page that leads home; unknown API paths stay JSON; the login gate covers pages", async () => {
  const r = await get("/nowhere");
  expect(r.status).toBe(404);
  const html = await r.text();
  expect(html).toContain("Page not found");
  expect(html).toContain('<a href="/">Go to Usage limits</a>');
  expect(current(html)).toEqual([]);
  const api = await get("/api/nowhere");
  expect(api.status).toBe(404);
  expect(await api.json()).toEqual({ error: "Not found" });
  for (const path of ["/", "/agents", "/spend", "/routing", "/nowhere"]) expect((await get(path, "")).status).toBe(403);
  expect(viewFor("/agents")).toBe("agents");
  expect(viewFor("/agentsx")).toBeNull();
  expect((await get("/shell.js")).headers.get("Content-Type")).toBe("text/javascript");
});

test("the pace control says it is the past window, and Future usage is gone", () => {
  const html = page("t");
  expect(html).not.toContain("Future usage");
  expect(html).not.toContain('id="future"');
  expect(html).not.toContain("Same as now");
  // The lookback belongs to the recent pace only: the default usual week never shows it.
  expect(html).toContain('<span class="ctl-group" id="burn-group" hidden><span class="ctl-label" id="burn-label">Pace over</span>');
  expect(html).toMatch(/<div class="seg span-seg" role="group" aria-labelledby="burn-label" id="burn-window">.*>1h<.*>3h<.*>6h<.*>24h<.*>7d</);
  // The assumption the old control stood for is in the projected line's own label.
  expect(overviewSource(readFileSync("src/dashboard/overview.js", "utf8"))).toContain("Projected at the last ${esc(wlabel())} pace");
});

test("old one-page anchors move to their pages; any other address is left alone", () => {
  const context: any = createContext({});
  runInContext(readFileSync("src/dashboard/shell.js", "utf8"), context);
  const { moved } = context.TLShell;
  expect(moved("/", "#controls")).toBe("/routing");
  expect(moved("/", "#agents")).toBe("/agents");
  expect(moved("/", "#spend")).toBe("/spend");
  expect(moved("/", "#limits")).toBeNull();
  // R-246-codex #1: the #limits cleanup is for "/" only; another page keeps its URL.
  const { cleansLimits } = context.TLShell;
  expect(cleansLimits("/", "#limits")).toBe(true);
  for (const path of ["/agents", "/spend", "/routing", "/nowhere"]) expect(cleansLimits(path, "#limits")).toBe(false);
  expect(moved("/", "")).toBeNull();
  expect(moved("/", "#toString")).toBeNull();
  expect(moved("/agents", "#controls")).toBeNull();
});

// Round 3 (orc, 1 Dec): the dashboard shows BrainBar's marks and colours. The path hashes pin the exact strings of
// NDProvider in BrainLayer brain-bar/Sources/BrainBar/NewDesign/NDProviderIcons.swift (origin/main 7de5f4e8), and Kiro's
// ghost from landing/logos/kiro.svg (byte-identical to kiro.dev/icon.svg), so a retyped or swapped path fails here.
test("every lab wears BrainBar's mark: exact paths, viewBoxes, fill rules and logo colours; no external fetch", () => {
  const context: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite });
  runInContext(overviewSource(readFileSync("src/dashboard/overview.js", "utf8")), context);
  const { markSvg, MARKS } = context.TL;
  const sha = (d: string) => createHash("sha256").update(d).digest("hex").slice(0, 16);
  const want: Record<string, [string, string, string]> = { // viewBox, fill rule, path hash
    claude: ["0 0 256 257", "nonzero", "e30df8236d015012"], codex: ["100 100 411 411", "evenodd", "78046aa9c64d9f1c"],
    cursor: ["0 0 466.73 532.09", "nonzero", "92b082080d9ddcca"], antigravity: ["0 0 24 24", "nonzero", "0b6d0ca9ffe55bec"],
  };
  for (const [id, [box, rule, hash]] of Object.entries(want)) {
    expect(sha(MARKS[id].d)).toBe(hash);
    const svg = markSvg(id);
    expect(svg).toContain(`viewBox="${box}"`);
    expect(svg).toContain(`d="${MARKS[id].d}"`);
    if (id !== "antigravity") expect(svg).toStartWith(`<svg class="lab-mark" viewBox="${box}" fill="currentColor" fill-rule="${rule}" aria-hidden="true">`);
  }
  // Antigravity: a blue linear base and three radial lobes fading to transparent, clipped to the arch, as BrainBar ab9b7c44d.
  const agy = markSvg("antigravity");
  expect(agy).not.toContain("currentColor");
  expect(agy).toMatch(/<linearGradient id="(agy\d+)-base" gradientUnits="userSpaceOnUse" x1="12" y1="8" x2="12" y2="23"><stop offset="0" stop-color="#5A9BFF"\/><stop offset="1" stop-color="#3186FF"\/>/);
  for (const [c, x, y, r] of [["#00B95C", 3.5, 11, 8.5], ["#FC413D", 20.5, 9, 8.5], ["#FBBC04", 11, 1.5, 7.5]])
    expect(agy).toContain(`cx="${x}" cy="${y}" r="${r}"><stop offset="0" stop-color="${c}"/><stop offset="1" stop-color="${c}" stop-opacity="0"/>`);
  const k = agy.match(/id="(agy\d+)-arch"/)![1];
  expect(agy).toContain(`<g clip-path="url(#${k}-arch)">`);
  expect(markSvg("antigravity").match(/id="(agy\d+)-arch"/)![1]).not.toBe(k); // each copy owns its gradients
  // Kiro: the white ghost (black eyes) on the purple tile, from its logo.
  const kiro = markSvg("kiro");
  expect(sha(MARKS.kiro.ghost)).toBe("c4868a6c8152584b");
  expect(kiro).toStartWith('<svg class="lab-mark" viewBox="0 0 1200 1200" aria-hidden="true"><rect width="1200" height="1200" rx="260" fill="#9046FF"/>');
  expect(kiro).toContain(`<path d="${MARKS.kiro.ghost}" fill="#FFFFFF"/>`);
  expect(kiro.match(/fill="#000000"/g)).toHaveLength(2);
  for (const id of [...Object.keys(want), "kiro"]) {
    expect(markSvg(id)).toContain('aria-hidden="true"');
    expect(markSvg(id)).not.toMatch(/https?:|href=/);
  }
  expect(markSvg("unknown-lab")).toContain("<rect"); // a neutral glyph, never an invented brand mark
});

test("Antigravity is the lab name and Gemini names only its model pool", () => {
  const overview = overviewSource(readFileSync("src/dashboard/overview.js", "utf8"));
  const pool = '"gemini", "Gemini models"';
  expect(overview).toContain(pool);
  expect(overview.replace(pool, "")).not.toMatch(/gemini/i);
  for (const file of ["src/dashboard/vendors.ts", "src/dashboard/page.ts", "src/dashboard/app.css"])
    expect(readFileSync(file, "utf8")).not.toMatch(/gemini/i);
});
