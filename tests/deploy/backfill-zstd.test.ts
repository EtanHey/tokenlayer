import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heldStore, program } from "../support/held-store";
import { listJsonl } from "../../src/ship/ship";

for (const failure of ["space", "offline"] as const) {
  test("damaged archive plus " + failure, async () => {
    const home = mkdtempSync(join(tmpdir(), "backfill-"));
    const store = heldStore("session_events", failure);
    store.release();
    try {
      for (const name of ["a", "b"]) writeFileSync(join(home, name + ".jsonl.zst"), "private contents");
      // A store outage stops the pass, so put the readable file second in discovery order.
      const [, good] = listJsonl(home, true);
      writeFileSync(good, Bun.zstdCompressSync(Buffer.from('{"type":"session_meta","payload":{"id":"synthetic"}}\n')));
      const result = await program("scripts/deploy/backfill.ts", {
        HOME: home, TOKENLAYER_CODEX_DIR: home, CLICKHOUSE_URL: store.url,
      }, ["--since", new Date(Date.now() - 60_000).toISOString(), "--rate-mb", "2"]).ended;
      expect(result.code).toBe(1);
      expect(result.err).toBe("Backfill failed: corrupt, truncated or unreadable zstd archive.\n" +
        "1 other file also failed.\n" + (failure === "space"
          ? "Backfill refused: projected free space below 35 GiB.\n" : "The store could not be reached.\n"));
    } finally { store.stop(); rmSync(home, { recursive: true, force: true }); }
  }, 10_000);
}

for (const mode of ["missing", "plain", "old", "installed", "damaged"]) {
  test(`backfill with zstd: ${mode}`, async () => {
    const home = mkdtempSync(join(tmpdir(), "backfill-"));
    const store = heldStore("session_events");
    store.release();
    try {
      const since = new Date(Date.now() - 60_000);
      const line = '{"type":"session_meta","payload":{"id":"synthetic"}}\n';
      writeFileSync(join(home, "plain.jsonl"), line);
      if (mode !== "plain") {
        const packed = mode === "damaged" ? Buffer.from("private contents") : Bun.zstdCompressSync(Buffer.from(line));
        writeFileSync(join(home, "plain.jsonl.zst"), packed); // Plain twin wins.
        const old = join(home, "old.jsonl.zst");
        writeFileSync(old, packed);
        utimesSync(old, 1, 1);
        if (mode !== "old") for (const name of ["first", "second"])
          writeFileSync(join(home, name + ".jsonl.zst"), packed);
      }
      const result = await program("scripts/deploy/backfill.ts", {
        HOME: home, TOKENLAYER_CODEX_DIR: home, CLICKHOUSE_URL: store.url,
        PATH: mode === "installed" || mode === "damaged" ? process.env.PATH! : home,
      }, ["--since", since.toISOString(), "--rate-mb", "2"]).ended;
      if (mode === "damaged") {
        expect(result.code).toBe(1);
        expect(result.err).toBe("Backfill failed: corrupt, truncated or unreadable zstd archive.\n");
      } else if (mode === "missing") {
        expect({ ...result, requests: store.requests() }).toEqual({
          code: 1, out: "", err: "Backfill requires zstd on PATH to read 3 compressed files.\n", requests: 0,
        });
      } else if (mode === "old") {
        expect({ ...result, requests: store.requests() }).toEqual({
          code: 1, out: "", err: "Backfill requires zstd on PATH to read 1 compressed file.\n", requests: 0,
        });
      } else {
        expect(result.code).toBe(0);
        expect(store.inserts).toHaveLength(mode === "installed" ? 3 : 1);
        expect(result.err).toBe("");
      }
    } finally { store.stop(); rmSync(home, { recursive: true, force: true }); }
  }, 10_000);
}
