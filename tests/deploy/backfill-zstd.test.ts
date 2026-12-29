import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heldStore, program } from "../support/held-store";
import { listJsonl } from "../../src/ship/ship";
import { loadState } from "../../src/ship/state";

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
          code: 1, out: "", err: "Backfill requires zstd on PATH to read 2 compressed files.\n", requests: 0,
        });
      } else {
        expect(result.code).toBe(0);
        expect(store.inserts).toHaveLength(mode === "installed" ? 3 : 1);
        expect(result.err).toBe(mode === "old"
          ? "warning: zstd CLI missing from PATH; skipping compressed rollouts (checkpoints unchanged)\n" : "");
      }
    } finally { store.stop(); rmSync(home, { recursive: true, force: true }); }
  }, 10_000);
}

for (const source of ["plain prefix", "replaced archive", "journal only", "legacy progress"]) {
  test(`backfill needs zstd for pending work before --since: ${source}`, async () => {
    const home = mkdtempSync(join(tmpdir(), "backfill-"));
    const store = heldStore("session_events");
    store.release();
    try {
      const state = join(home, "progress"), plain = join(home, "session.jsonl"), archive = plain + ".zst";
      const peer = join(home, "peer.jsonl");
      const prefix = '{"type":"session_meta","payload":{"id":"synthetic"}}\n';
      const suffix = '{"type":"event_msg","payload":{"type":"task_complete"}}\n';
      const pack = (text: string) => {
        writeFileSync(archive, Bun.zstdCompressSync(Buffer.from(text)));
        utimesSync(archive, 1, 1);
      };
      const run = (since: number, withZstd: boolean) => program("scripts/deploy/backfill.ts", {
        HOME: home, TOKENLAYER_CODEX_DIR: home, TOKENLAYER_SHIP_STATE: state, CLICKHOUSE_URL: store.url,
        ...(withZstd ? {} : { PATH: home }),
      }, ["--since", new Date(since).toISOString(), "--rate-mb", "2"]).ended;

      if (source === "replaced archive") pack(prefix);
      else writeFileSync(plain, prefix);
      expect((await run(0, true)).code).toBe(0);
      expect(store.inserts.map(row => row.byte_offset)).toEqual([0]);
      const acknowledged = loadState(state).files;
      expect(acknowledged[plain].offset).toBe(prefix.length);

      if (source === "journal only") unlinkSync(state);
      if (source === "legacy progress") {
        // Only the path survives migration. Preflight must leave the old snapshot intact.
        writeFileSync(state, JSON.stringify({ version: 2, files: acknowledged }));
        unlinkSync(state + ".generations");
      }
      unlinkSync(source === "replaced archive" ? archive : plain);
      pack(prefix + suffix);
      const since = Date.now() - 60_000;
      writeFileSync(peer, prefix);
      const progress = () => JSON.stringify([state, state + ".generations", state + ".generations.log"]
        .map(file => existsSync(file) ? readFileSync(file, "utf8") : null));
      const before = progress(), requests = store.requests();
      const missing = await run(since, false);
      const refusal = { ...missing, requests: store.requests() - requests, unchanged: progress() === before };

      // With zstd, resume at the acknowledged byte or replay if the checkpoint is lost or obsolete.
      expect((await run(since, true)).code).toBe(0);
      const replay = source === "journal only" || source === "legacy progress";
      expect(store.inserts.filter(row => row.path === plain).map(row => row.byte_offset))
        .toEqual(replay ? [0, 0, prefix.length] : [0, prefix.length]);
      expect(store.inserts.filter(row => row.path === peer)).toHaveLength(1);
      expect(loadState(state).files[plain].compressed?.complete).toBe(true);
      expect((await run(since, false)).code).toBe(0); // The unchanged archive is now complete.
      expect(refusal).toEqual({
        code: 1, out: "", err: "Backfill requires zstd on PATH to read 1 compressed file.\n",
        requests: 0, unchanged: true,
      });
    } finally { store.stop(); rmSync(home, { recursive: true, force: true }); }
  }, 10_000);
}
