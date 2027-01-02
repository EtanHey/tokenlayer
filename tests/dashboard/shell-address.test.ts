// The shell cleans legacy links and restores sidebar state before the page is drawn.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const source = (name: string) => readFileSync(`src/dashboard/${name}`, "utf8");

/** A stand-in element: classes, attributes and click handlers are real, everything else is accepted and ignored. */
function element(dataset: Record<string, string> = {}) {
  const classes = new Set<string>(), attributes = new Map<string, string>(), clicks: (() => void)[] = [];
  return {
    dataset, hidden: false, textContent: "", innerHTML: "",
    classList: {
      add: (name: string) => { classes.add(name); },
      remove: (name: string) => { classes.delete(name); },
      contains: (name: string) => classes.has(name),
      toggle: (name: string, on = !classes.has(name)) => { if (on) classes.add(name); else classes.delete(name); return on; },
    },
    setAttribute: (name: string, value: string) => { attributes.set(name, value); },
    getAttribute: (name: string) => attributes.get(name) ?? null,
    removeAttribute: (name: string) => { attributes.delete(name); },
    addEventListener: (event: string, run: () => void) => { if (event === "click") clicks.push(run); },
    querySelector: () => element(), querySelectorAll: () => [], replaceChildren() {}, focus() {},
    click: () => { for (const run of clicks) run(); },
  };
}

/** Run the shell in the document head before there is a body. */
function open(link: string, opts: { storage?: () => Pick<Storage, "getItem" | "setItem">; rail?: boolean } = {}) {
  let url = new URL(link, "https://dash.test");
  const html = element(), rail = element(), ready: (() => void)[] = [], moves: string[] = [];
  const elements = new Map<string, ReturnType<typeof element>>();
  const document: Record<string, unknown> = {
    documentElement: html,
    addEventListener: (event: string, run: () => void) => { if (event === "DOMContentLoaded") ready.push(run); },
    getElementById: (id: string) => {
      if (id === "rail-toggle") return opts.rail === false ? null : rail;
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    },
    querySelector: () => element(),
  };
  const context = createContext({
    document, URL, URLSearchParams, addEventListener() {},
    location: { get pathname() { return url.pathname; }, get search() { return url.search; }, get hash() { return url.hash; },
      replace: (to: string) => { moves.push(to); } },
    history: { scrollRestoration: "auto", replaceState: (_state: unknown, _title: string, to: string) => { url = new URL(to, url); } },
  });
  Object.defineProperty(context, "localStorage", { get: opts.storage ?? (() => ({ getItem: () => null, setItem() {} })) });
  runInContext(source("shell.js"), context);
  return {
    html, rail, moves,
    address: () => url.pathname + url.search + url.hash,
    ready: () => { for (const run of ready) run(); },
  };
}

test("an old #limits link keeps the prediction and lookback it carries", () => {
  const p = open("/?forecast=pace&pace=24h#limits");
  expect(p.address()).toBe("/?forecast=pace&pace=24h"); // only the fragment went
});

test("an old #limits link without a choice leaves a clean address", () => {
  const p = open("/#limits");
  expect(p.address()).toBe("/");
});

test("#limits on another page is left alone, and the moved anchors still go to their pages", () => {
  for (const link of ["/agents?span=30d#limits", "/spend#limits", "/routing#limits", "/nowhere?forecast=pace#limits"]) {
    const p = open(link);
    expect(p.address()).toBe(link);
    expect(p.moves).toEqual([]);
  }
  for (const [link, to] of [["/#controls", "/routing"], ["/#agents", "/agents"], ["/#spend", "/spend"]])
    expect(open(link!).moves).toEqual([to!]);
});

test("a collapsed sidebar is on the page before it is drawn, and the button says so once it exists", () => {
  const saved = (value: string | null) => () => ({ getItem: (key: string) => key === "tokenlayer.rail" ? value : null, setItem() {} });
  for (const [value, collapsed] of [["1", true], ["0", false], [null, false]] as const) {
    const p = open("/", { storage: saved(value) });
    expect(p.html.classList.contains("rail")).toBe(collapsed); // already here, before DOMContentLoaded
    expect(p.rail.getAttribute("aria-expanded")).toBeNull();
    p.ready();
    expect(p.html.classList.contains("rail")).toBe(collapsed);
    expect(p.html.classList.contains("rail-anim")).toBe(false); // nothing eases on load
    expect(p.rail.getAttribute("aria-expanded")).toBe(String(!collapsed));
    expect(p.rail.getAttribute("aria-label")).toBe(collapsed ? "Expand the sidebar" : "Collapse the sidebar");
  }
});

test("each click turns the sidebar, its button's words and the saved state together", () => {
  const store = new Map<string, string>();
  const p = open("/", { storage: () => ({ getItem: (key) => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value); } }) });
  p.ready();
  for (const [collapsed, value, label] of [[true, "1", "Expand the sidebar"], [false, "0", "Collapse the sidebar"]] as const) {
    p.rail.click();
    expect(p.html.classList.contains("rail")).toBe(collapsed);
    expect(p.html.classList.contains("rail-anim")).toBe(true); // the width eases only when the person asks
    expect(p.rail.getAttribute("aria-expanded")).toBe(String(!collapsed));
    expect(p.rail.getAttribute("aria-label")).toBe(label);
    expect(store.get("tokenlayer.rail")).toBe(value);
  }
});

test("storage that throws leaves the sidebar open and its button working; a page without the button is fine", () => {
  const denied = () => { throw new Error("storage denied"); };
  // Storage can refuse as a whole, or only when it is read or written.
  for (const storage of [denied, () => ({ getItem: denied, setItem: denied })]) {
    const p = open("/", { storage });
    p.ready();
    expect(p.html.classList.contains("rail")).toBe(false);
    expect(p.rail.getAttribute("aria-expanded")).toBe("true");
    p.rail.click();
    expect(p.html.classList.contains("rail")).toBe(true);
    expect(p.rail.getAttribute("aria-expanded")).toBe("false");
    expect(p.rail.getAttribute("aria-label")).toBe("Expand the sidebar");
  }
  expect(() => open("/", { rail: false }).ready()).not.toThrow();
});
