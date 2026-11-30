import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClickHouse } from "../../src/lib/clickhouse";
import { sha256Hex } from "../../src/lib/hash";
import { shipOnce, type ShipOptions } from "../../src/ship/ship";
import { loadState, saveState } from "../../src/ship/state";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "ship-reboot-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "session.jsonl"), statePath = join(dir, "state.json");
  const line = (text: string) => JSON.stringify({ type: "user", sessionId: "synthetic", timestamp: new Date().toISOString(), message: { role: "user", content: text } }) + "\n";
  writeFileSync(path, line("before"));
  const rows: Record<string, unknown>[] = [], logs: string[] = [];
  const server = Bun.serve({ port: 0, async fetch(req) {
    for (const raw of (await req.text()).trim().split("\n")) if (raw) rows.push(JSON.parse(raw));
    return new Response("");
  } });
  cleanup.push(() => server.stop(true));
  let devDelta = 0, inoDelta = 0, birthDelta = 0;
  const opts: ShipOptions = {
    machine: "synthetic", roots: [{ kind: "claude", dir }], statePath, rateBytesPerSec: 0,
    clickhouse: new ClickHouse({ url: `http://127.0.0.1:${server.port}`, user: "u", password: "p", database: "tokenlayer" }),
    stat: p => { const st = statSync(p); st.dev += devDelta; st.ino += inoDelta; st.birthtimeMs += birthDelta; return st; },
    log: msg => logs.push(msg),
  };
  const checkpoint = () => loadState(statePath).files[path];
  function legacy(oldDevDelta = 0) {
    for (const file of [statePath, statePath + ".generations"]) {
      const state = loadState(file), cp = state.files[path];
      const st = statSync(path);
      cp.identity = sha256Hex(`${st.dev + oldDevDelta}:${st.ino}:${st.birthtimeMs}`).slice(0, 16);
      delete (cp as unknown as Record<string, unknown>).birthtimeMs;
      delete (cp as unknown as Record<string, unknown>).migratedBy;
      saveState(file, state);
    }
  }
  return { opts, path, rows, logs, checkpoint, legacy,
    reboot: () => { devDelta++; }, rotate: () => { inoDelta++; }, rebirth: () => { birthDelta++; },
    append: () => appendFileSync(path, line("after")),
  };
}

for (const kind of ["claude", "codex"] as const) {
  test(`${kind}: fresh plain checkpoint keeps baseline row generation and insert token`, async () => {
    const f = fixture();
    f.opts.roots[0].kind = kind;
    const st = statSync(f.path);
    const generation = sha256Hex(`${st.dev}:${st.ino}:${st.birthtimeMs}`).slice(0, 16);
    const insert = f.opts.clickhouse.insert.bind(f.opts.clickhouse);
    f.opts.clickhouse.insert = async (table, rows, token) => {
      expect(rows.map(row => (row as { generation: string }).generation)).toEqual([generation]);
      const end = Buffer.byteLength(await Bun.file(f.path).text());
      expect(token).toBe(sha256Hex(`synthetic\0${f.path}\0${generation}\0${0}\0${end}\0${sha256Hex(JSON.stringify(rows))}`));
      await insert(table, rows, token);
    };
    expect((await shipOnce(f.opts)).lines).toBe(1);
    expect(f.checkpoint().generation).toBe(generation);
    expect(f.checkpoint().identity).toBe(sha256Hex(`${st.ino}:${st.birthtimeMs}`).slice(0, 16));
  });
}

for (const mode of ["legacy exact", "legacy reboot fallback", "new format reboot"] as const) {
  test(`${mode}: unchanged real file sends zero rows, preserves generation and upgrades checkpoint/journal`, async () => {
    const f = fixture();
    expect((await shipOnce(f.opts)).lines).toBe(1);
    const before = f.checkpoint();
    if (mode !== "new format reboot") f.legacy();
    if (mode !== "legacy exact") f.reboot();
    expect(await shipOnce(f.opts)).toMatchObject({ lines: 0, resets: 0 });
    expect(f.rows).toHaveLength(1);
    expect(f.logs.filter(l => l.startsWith("reset "))).toHaveLength(0);
    const upgraded = f.checkpoint() as unknown as Record<string, unknown>;
    expect(upgraded.birthtimeMs).toBe(statSync(f.path).birthtimeMs);
    expect(upgraded.identity).toBe(sha256Hex(`${statSync(f.path).ino}:${statSync(f.path).birthtimeMs}`).slice(0, 16));
    expect(upgraded.generation).toBe(before.generation);
    expect(upgraded.migratedBy).toBe(mode === "legacy reboot fallback" ? "inode+prefix" : undefined);
    expect(f.logs.filter(l => l.includes("inode+prefix"))).toHaveLength(mode === "legacy reboot fallback" ? 1 : 0);
    expect(loadState(f.opts.statePath + ".generations").files[f.path]).toEqual(f.checkpoint());
    await shipOnce(f.opts);
    expect(f.logs.filter(l => l.includes("inode+prefix"))).toHaveLength(mode === "legacy reboot fallback" ? 1 : 0);
    f.append();
    expect(await shipOnce(f.opts)).toMatchObject({ lines: 1, resets: 0 });
    expect(f.rows).toHaveLength(2);
    expect(f.checkpoint().generation).toBe(before.generation);
  });
}

for (const legacy of [false, true]) {
  for (const control of ["inode", "birthtime", "truncate", "prefix"] as const) {
    if (legacy && control === "birthtime") continue; // Legacy birth time is explicitly UNKNOWN on fallback.
    test(`${legacy ? "legacy" : "new"} ${control} change resets after reboot`, async () => {
      const f = fixture();
      await shipOnce(f.opts);
      if (legacy) f.legacy();
      f.reboot();
      if (control === "inode") f.rotate();
      if (control === "birthtime") f.rebirth();
      if (control === "truncate") writeFileSync(f.path, "{}\n");
      if (control === "prefix") {
        const text = await Bun.file(f.path).text();
        writeFileSync(f.path, text.replace("before", "rewrite"));
      }
      expect((await shipOnce(f.opts)).resets).toBe(1);
      expect(f.logs.filter(l => l.startsWith("reset "))).toHaveLength(1);
      expect(f.logs.filter(l => l.includes("inode+prefix"))).toHaveLength(0);
    });
  }
}
