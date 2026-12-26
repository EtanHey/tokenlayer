import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { overviewSource } from "../../src/dashboard/overview-source";

const source = (file: string) => readFileSync("src/dashboard/" + file, "utf8");
// Let the page finish the current chain of promise callbacks without advancing its clock.
const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

class ElementStub {
  textContent = "";
  innerHTML = "";
  hidden = false;
  isConnected = true;
  dataset: Record<string, string> = {};
  children: ElementStub[] = [];
  attrs = new Map<string, string>();
  classList = { toggle() {} };
  listeners = new Map<string, Set<(event: unknown) => unknown>>();
  parts = new Map<string, ElementStub>();
  querySelector = (key: string): ElementStub => {
    if (!this.parts.has(key)) this.parts.set(key, new ElementStub());
    return this.parts.get(key)!;
  };
  querySelectorAll(_selector: string): ElementStub[] { return []; }
  contains() { return false; } // No focused element in this fixture.
  addEventListener = (name: string, fn: (event: unknown) => unknown) => {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name)!.add(fn);
  };
  fire(name: string, event = {}) {
    const listeners = [...(this.listeners.get(name) ?? [])];
    return Promise.all(listeners.map(fn => fn(event)));
  }
  setAttribute(name: string, value: string) { this.attrs.set(name, value); }
  removeAttribute(name: string) { this.attrs.delete(name); }
  toggleAttribute() {}
  append(...children: ElementStub[]) { this.children.push(...children); }
  replaceChildren() { this.textContent = this.innerHTML = ""; this.children = []; }
  get lastElementChild() { return this.querySelector(":last-child"); }
  showModal() {}
  close() {}
}

function page(name: string, fetch: (url: string, init: RequestInit) => Promise<Response>) {
  const doc = new ElementStub(), win = new ElementStub();
  const document = Object.assign(doc, {
    body: { dataset: { page: name } }, getElementById: doc.querySelector,
    createElement: () => new ElementStub(),
  });
  const location = new URL("https://example.com/" + name);
  const context = {
    document, fetch, location, URLSearchParams, AbortController, addEventListener: win.addEventListener,
    history: { replaceState(_state: unknown, _title: string, url: string) { location.href = new URL(url, location).href; } },
    ResizeObserver: class { observe() {} }, MutationObserver: class { observe() {} },
    getSelection: () => ({ isCollapsed: true }),
    setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {},
  };
  runInNewContext(source("model-families.js") + "\n" + source("span-picker.js"), context);
  return { document, win, context, get: document.querySelector, location };
}

test("hiding Usage clears revealed and pending identities, independently of pagehide", async () => {
  let reply = Promise.withResolvers<void>();
  let signal: AbortSignal | null | undefined;
  const { document, win, context } = page("usage", async (url, init) => {
    if (url === "/api/identity") {
      signal = init.signal;
      await reply.promise; // deliver even after cancellation
      return Response.json({ status: "available", email: "someone@example.com" });
    }
    return new Promise<Response>(() => {}); // keep unrelated page reads pending
  });
  // Expose the private control alongside the normal VM exports. Keep the real event bindings.
  const script = overviewSource(source("overview.js")).replace("root.TL = {", "root.TL = { identityControl,");
  const parent = new ElementStub();
  runInNewContext(script + "\nTL.identityControl(parent, 'codex', 'handle');", { ...context, parent });
  const [, value, button] = parent.children[0].children;
  const closed = () => {
    expect(value.textContent).toBe("");
    expect(button.attrs.get("aria-expanded")).toBe("false");
    expect(button.attrs.has("aria-busy")).toBe(false);
  };
  const reveal = button.fire("click");
  reply.resolve();
  await reveal;
  document.fire("visibilitychange");
  expect(value.textContent).toBe("someone@example.com");
  document.hidden = true;
  document.fire("visibilitychange");
  closed();

  document.hidden = false;
  reply = Promise.withResolvers<void>();
  const pending = button.fire("click");
  expect(button.attrs.get("aria-busy")).toBe("true");
  document.hidden = true;
  document.fire("visibilitychange");
  closed();
  expect(signal?.aborted).toBe(true);
  reply.resolve();
  await pending;
  closed();

  document.hidden = false;
  await button.fire("click");
  expect(value.textContent).toBe("someone@example.com");
  win.fire("pagehide");
  closed();
});

async function startPicker() {
  const rows = new ElementStub(), refresh = new ElementStub(), segment = new ElementStub();
  const feedback = new ElementStub(), reads: string[] = [], paints: string[] = [];
  const pending = Promise.withResolvers<string>();
  const timers = new Map<() => void, number>();
  let signal!: AbortSignal;
  const picker = runInNewContext(source("span-picker.js") + "\nspanPicker(options)", {
    document: {}, AbortController,
    setTimeout(fn: () => void, ms: number) { timers.set(fn, ms); return fn; },
    clearTimeout(fn: () => void) { timers.delete(fn); },
    options: {
      initial: "3h", label: String, sync() {}, focus() {}, feedback, targets: [rows],
      refreshButton: refresh, segment: () => segment,
      read(key: string, _force: boolean, controllerSignal: AbortSignal) {
        reads.push(key);
        signal = controllerSignal;
        return reads.length === 2 ? pending.promise : Promise.resolve(key);
      },
      show(key: string) { paints.push(key); rows.textContent = key; return true; },
    },
  });
  await picker.refresh();
  picker.select("24h");
  function advanceTo(ms: number) {
    for (const [fn, due] of timers) if (due <= ms) { timers.delete(fn); fn(); }
  }
  return { picker, reads, paints, pending, signal, advanceTo, rows, refresh, segment,
    status: feedback.querySelector("[role=status]"), back: feedback.querySelector("button") };
}

test("a hung span releases at 20 seconds and a late answer cannot repaint", async () => {
  const { pending, signal, advanceTo, rows, refresh, segment, status, back, paints } = await startPicker();
  advanceTo(2_000);
  expect(status.textContent).toContain("taking longer");
  advanceTo(19_999);
  expect(signal.aborted).toBe(false);
  expect(rows.attrs.get("aria-busy")).toBe("true");
  expect(refresh.attrs.get("aria-busy")).toBe("true");
  expect(segment.attrs.has("data-loading")).toBe(true);
  advanceTo(20_000);
  expect(signal.aborted).toBe(true);
  expect(rows.attrs.has("aria-busy")).toBe(false);
  expect(refresh.attrs.has("aria-busy")).toBe(false);
  expect(segment.attrs.has("data-loading")).toBe(false);
  expect(status.textContent).toContain("timed out");
  expect(back.hidden).toBe(false);
  expect(back.textContent).toBe("Back to 3h");
  expect(rows.textContent).toBe("3h");
  pending.resolve("24h");
  await nextTurn();
  expect(paints).toEqual(["3h"]);
  expect(status.textContent).toContain("timed out");
});

test("only reselecting the failed span retries it, and only once", async () => {
  const { picker, pending, reads, paints, status } = await startPicker();
  pending.reject(new Error("offline"));
  await nextTurn();
  expect(status.textContent).toContain("Could not load");
  await picker.refresh();
  expect(reads).toEqual(["3h", "24h"]);
  expect(paints).toEqual(["3h"]);
  picker.select("24h");
  await nextTurn();
  expect(paints).toEqual(["3h", "24h"]);
  picker.select("24h");
  expect(reads).toEqual(["3h", "24h", "24h"]);
});

test("confirming a split waits for a pending read before POST and readback", async () => {
  const held = Promise.withResolvers<Response>();
  const order: string[] = [];
  let reads = 0;
  const off = { applied: "OFF", events: [] }, on = { applied: "ON", events: [] };
  const { context, get } = page("routing", async (url, init) => {
    if (url === "/api/accounts") return Response.json([]);
    if (url === "/api/state") {
      if (++reads === 1) return Response.json(off);
      if (reads === 2) return held.promise;
      order.push("readback");
      return Response.json(on);
    }
    if (url === "/api/fable-split") {
      order.push(init.method + " " + JSON.parse(String(init.body)).mode);
      return Response.json({ applied: "APPLYING", events: [] });
    }
    return new Promise<Response>(() => {});
  });
  runInNewContext(source("routing.js"), context);
  await nextTurn();
  expect(get("#split-state").lastElementChild.textContent).toBe("Off");
  get("#refresh-now").fire("click");
  expect(reads).toBe(2);
  get("#power-btn").fire("click");
  const submitted = get("#power-dialog").fire("submit", { submitter: get("#power-go"), preventDefault() {} });
  await nextTurn();
  expect(order).toEqual([]);
  order.push("release");
  held.resolve(Response.json(off));
  await submitted;
  expect(order).toEqual(["release", "POST partition", "readback"]);
  expect(get("#split-state").lastElementChild.textContent).toBe("On");
});

test("Routing keeps chart and thread windows together in either selection order", () => {
  for (const chartFirst of [true, false]) {
    const { context, get, location } = page("routing", () => new Promise<Response>(() => {}));
    runInNewContext(source("routing.js"), context);
    const chart = (span: string) => get("#traffic-span").fire("click", { target: { closest: () => ({ dataset: { span } }) } });
    const threads = (window: string) => get("#threads-window").fire("click", { target: { closest: () => ({ dataset: { window } }) } });
    if (chartFirst) { chart("7d"); threads("24h"); }
    else { threads("24h"); chart("7d"); }
    expect(Object.fromEntries(location.searchParams)).toEqual({ span: "7d", threads: "24h" });
    if (chartFirst) chart("48h"); else threads("3h");
    expect(Object.fromEntries(location.searchParams)).toEqual(chartFirst ? { threads: "24h" } : { span: "7d" });
  }
});

test("Spend keeps the last rows for a wrong-source response and accepts the correct retry", async () => {
  const as_of = new Date().toISOString();
  const apps = { as_of, source: "apps", span: "week", from: as_of.slice(0, 10), words: "original",
    total: { tokens: 0, cost: null }, rows: [] };
  const hub = { source: "hub", span: "week", total: 100, rows: [{ project: "sample", requests: 1, tokens: 100 }] };
  const paths: string[] = [];
  const { context, document, get } = page("spend", async url => {
    paths.push(url);
    return Response.json(paths.length === 1 ? apps : { as_of, spend: paths.length === 2 ? { ...apps, words: "wrong" } : hub });
  });
  const button = new ElementStub();
  button.dataset.value = "hub";
  document.querySelectorAll = (selector: string) => selector === "#spend-source button" ? [button] : [];
  runInNewContext(overviewSource(source("overview.js")), context);
  await nextTurn();
  expect(get("spend-read").innerHTML).toBe("original");
  const rows = get("spend-rows").innerHTML;
  expect(rows).toContain("No usage");
  button.fire("click");
  await nextTurn();
  expect(get("spend-read").innerHTML).toBe("original");
  expect(get("spend-rows").innerHTML).toBe(rows);
  expect(get("spend-feedback").querySelector("[role=status]").textContent).toContain("Could not load");
  expect(get("spend-feedback").querySelector("button").hidden).toBe(false);
  button.fire("click");
  await nextTurn();
  expect(paths).toEqual(["/api/spend?span=week", "/api/overview?spend=week", "/api/overview?spend=week"]);
  expect(get("spend-rows").innerHTML).toContain("sample");
  expect(get("spend-feedback").querySelector("[role=status]").textContent).toBe("");
});

test("family counts and names take precedence even at zero, with a legacy remainder", () => {
  const { tokenSegments, tokenDetails } = runInNewContext(source("model-families.js") + "\nModelFamilies");
  const row = { tokens: 100, opus_tokens: 60, other_tokens: 0, family_fable_tokens: 40, fable_tokens: 0 };
  for (const [input, counts, title] of [
    [row, [60, 40], "60 on Opus, 40 on Fable"],
    [{ ...row, opus_tokens: 100, family_fable_tokens: 0, fable_tokens: 40 }, [100], "100 on Opus"],
    [{ tokens: 100, fable_tokens: 40 }, [60, 40], "60 on Unknown models, 40 on Fable"],
  ] as const) {
    const parts = tokenSegments(input);
    expect(parts.map((part: { count: number }) => part.count)).toEqual(counts);
    expect(tokenDetails(parts, String)).toBe(title);
  }
});

test("the dashboard listen port defaults to 8448 and respects an override", () => {
  // Evaluate just Bun.serve's port option, without loading configuration or opening a socket.
  const expression = source("server.ts").match(/Bun\.serve\(\{[^}]*?\bport:\s*([^\n]+),/)![1];
  expect(runInNewContext(expression, { env: {} })).toBe(8448);
  expect(runInNewContext(expression, { env: { TOKENLAYER_DASHBOARD_PORT: "9001" } })).toBe(9001);
});
