import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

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
