import { mkdtempSync as createTemp, rmSync as removeTemp } from 'node:fs';
import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, realpathSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifySource } from '../../scripts/history/source';
import { ClickHouse } from '../../src/lib/clickhouse';
import { sha256Hex } from '../../src/lib/hash';
import { shipOnce } from '../../src/ship/ship';
import { loadState } from '../../src/ship/state';
test('allowlist bypasses cutoff only for selected files; cap and stop preserve exact progress', async () => {
    const dir = ownedTemp(join(tmpdir(), 'history-options-'));
    const path = join(dir, 'a.jsonl');
    const line = '{"type":"fixture"}\n';
    for (const name of ['a.jsonl', 'b.jsonl']) {
        writeFileSync(join(dir, name), line.repeat(40));
        utimesSync(join(dir, name), 1, 1);
    }
    const client = new ClickHouse({ url: 'unused', user: '', password: '', database: 'tokenlayer' });
    let inserts = 0, stopped = false;
    client.insert = async () => { inserts++; };
    const opts = { machine: 'm4', roots: [{ kind: 'codex' as const, dir }], statePath: join(dir, 'state'),
        clickhouse: client, files: [path], sinceMs: Date.now(), rateBytesPerSec: 0 };
    expect((await shipOnce({ ...opts, maxLines: 32 })).lines).toBe(32);
    expect(loadState(opts.statePath).files[path].offset).toBe(32 * line.length);
    expect(Object.keys(loadState(opts.statePath).files)).toEqual([path]);
    client.insert = async () => { inserts++; stopped = true; };
    expect((await shipOnce({ ...opts, batchBytes: line.length, shouldStop: () => stopped })).lines).toBe(1);
    expect(loadState(opts.statePath).files[path].offset).toBe(33 * line.length);
    expect(inserts).toBe(2);
});

for (const scan of ['unrelated sibling', 'unrelated root', 'unrestricted', 'blocked parent'] as const) {
    test('history folder errors follow the scan scope: ' + scan, async () => {
        const dir = realpathSync(ownedTemp(join(tmpdir(), 'history-folders-')));
        const root = join(dir, 'source'), parent = join(root, 'grouped'), other = join(dir, 'other');
        const sibling = join(root, 'group'); // A string prefix of the selected path, but not an ancestor.
        mkdirSync(parent, { recursive: true });
        mkdirSync(sibling);
        mkdirSync(other);
        const path = join(parent, 'a.jsonl');
        const line = '{"type":"user","sessionId":"synthetic","message":{"role":"user","content":"fixture"}}\n';
        writeFileSync(path, line);
        const hash = sha256Hex(line);
        const roots = [root, other].map(dir => ({ kind: 'claude' as const, dir }));
        await verifySource({ kind: 'claude', path, sessionId: 'synthetic', physicalSha256: hash,
            decodedSha256: hash, decodedBytes: line.length, prefixSha256: hash, prefixBytes: line.length }, roots);
        const clickhouse = new ClickHouse({ url: 'unused', user: '', password: '', database: 'tokenlayer' });
        let inserts = 0;
        clickhouse.insert = async () => { inserts++; };
        const statePath = join(dir, 'state');
        const blocked = scan === 'blocked parent' ? parent : scan === 'unrelated root' ? other : sibling;
        try {
            chmodSync(blocked, 0);
            const run = shipOnce({ machine: 'synthetic', roots, statePath, clickhouse, rateBytesPerSec: 0,
                files: scan === 'unrestricted' ? undefined : [path] });
            if (scan === 'unrestricted' || scan === 'blocked parent')
                await expect(run).rejects.toThrow('folder scan incomplete: EACCES=1');
            else expect((await run).lines).toBe(1);
            expect(inserts).toBe(scan === 'blocked parent' ? 0 : 1);
            const checkpoint = loadState(statePath).files[path];
            if (scan === 'blocked parent') expect(checkpoint).toBeUndefined();
            else expect(checkpoint.offset).toBe(line.length);
        } finally {
            chmodSync(blocked, 0o700);
        }
    });
}

const ownedDirs = new Set<string>();
function ownedTemp(prefix: string) { const dir = createTemp(prefix); ownedDirs.add(dir); return dir; }
afterEach(() => { for (const dir of ownedDirs) removeTemp(dir, { recursive: true, force: true }); ownedDirs.clear(); });
