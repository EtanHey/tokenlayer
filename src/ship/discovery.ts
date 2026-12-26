import { readdirSync, statSync, type Stats } from "node:fs";

type Folder = { stamp: string; entries: { name: string; directory: boolean }[] };
type Registry<T> = { path?: string; loaded: number; data: T; stamps: Map<string, string> };

/** Owned by one daemon loop. Never serialized with acknowledged progress. */
export type DiscoveryCache = {
  folders?: Map<string, Folder>;
  cursor?: Registry<Map<string, string>>;
  kiro?: Registry<Set<string>>;
};

function stamp(st: Stats) {
  return `${st.dev}:${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
}

export function folderReader(cache: DiscoveryCache | undefined, now: () => number) {
  const previous = cache?.folders;
  const next = new Map<string, Folder>();
  if (cache) cache.folders = next;
  return (dir: string) => {
    // Sample before listing. A concurrent addition must invalidate the next pass.
    const st = cache && statSync(dir);
    const stable = st && now() - st.mtimeMs >= 2000 && now() - st.ctimeMs >= 2000;
    const key = st ? stamp(st) : "";
    let folder = previous?.get(dir);
    if (!stable || folder?.stamp !== key) {
      folder = { stamp: key, entries: [] };
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory() || (e.isFile() && (e.name.endsWith(".jsonl") || e.name.endsWith(".jsonl.zst"))))
          folder.entries.push({ name: e.name, directory: e.isDirectory() });
      }
    }
    if (stable) next.set(dir, folder);
    return folder;
  };
}

/** Refresh once per source on the first changed transcript, or on expiry.
 * Track observed files separately from checkpoints (empty, partial and pre-cutoff files too). */
export function registryReader<T>(previous: Registry<T> | undefined, path: string | undefined,
  read: (path?: string) => T, save: (value?: Registry<T>) => void, now: () => number) {
  const stamps = new Map<string, string>();
  let current = previous;
  let refreshed = false;
  return (file: string, st: Stats) => {
    const key = stamp(st);
    const time = now();
    if (!current || (!refreshed && (current.path !== path || time < current.loaded ||
        time - current.loaded >= 600_000 || previous?.stamps.get(file) !== key))) {
      current = undefined;
      save(undefined); // An unreadable registry must never fall back to stale attribution.
      current = { path, loaded: time, data: read(path), stamps };
      refreshed = true;
    }
    stamps.set(file, key);
    save({ ...current, stamps });
    return current.data;
  };
}
