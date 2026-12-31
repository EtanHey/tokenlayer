import { existsSync, readdirSync, statSync, type Dirent, type Stats } from "node:fs";

type FolderStamp = Pick<Stats, "dev" | "ino" | "size" | "mtimeMs" | "ctimeMs">;
type Folder = { stamp?: FolderStamp; entries: Dirent[]; paths?: string[] };
export const isSessionPath = (path: string, compressed: boolean) => path.endsWith(".jsonl") || compressed && path.endsWith(".jsonl.zst");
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
    const stable = st && now() - Math.max(st.mtimeMs, st.ctimeMs) >= 2000;
    const cached = previous?.get(dir);
    const old = cached?.stamp;
    if (stable && old && old.dev === st.dev && old.ino === st.ino && old.size === st.size &&
        old.mtimeMs === st.mtimeMs && old.ctimeMs === st.ctimeMs) {
      next.set(dir, cached);
      return cached;
    }
    const entries = readdirSync(dir, { withFileTypes: true })
      .filter(e => e.isDirectory() || (e.isFile() && isSessionPath(e.name, true)));
    const folder: Folder = { entries };
    if (stable) {
      const { dev, ino, size, mtimeMs, ctimeMs } = st;
      folder.stamp = { dev, ino, size, mtimeMs, ctimeMs };
      next.set(dir, folder);
    }
    return folder;
  };
}

/** Refresh once per source on the first changed transcript, or on expiry.
 * Track observed files separately from checkpoints (empty, partial and pre-cutoff files too). */
export function registryReader<T>(previous: Registry<T> | undefined, path: string | undefined,
  read: (path: string | undefined, exists: (path: string) => boolean) => T,
  save: (value?: Registry<T>) => void, now: () => number, missing: Set<string>) {
  const stamps = new Map<string, string>();
  let current = previous;
  return (file: string, st: Stats) => {
    const key = stamp(st);
    const time = now();
    if (!current || (current === previous && (current.path !== path || time < current.loaded ||
        time - current.loaded >= 600_000 || current.stamps.get(file) !== key))) {
      current = undefined;
      save(undefined); // An unreadable registry must never fall back to stale attribution.
      // Share a miss across sources for this pass only. A present but empty DB is cacheable.
      const data = read(path, file => {
        if (missing.has(file)) return false;
        if (existsSync(file)) return true;
        missing.add(file);
        return false;
      });
      current = { path, loaded: time, data, stamps };
      if (path && !missing.has(path)) save(current);
    } else if (!stamps.size) {
      save({ ...current, stamps });
    }
    stamps.set(file, key);
    return current.data;
  };
}
