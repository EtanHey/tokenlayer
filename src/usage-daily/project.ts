import { KNOWN_REPOS, repoFromCwd } from "../lib/repo";

// Mirrors tokenlayer_project_slug / tokenlayer_repo in src/lib/repo.ts (same patterns and longest-first order).
const slugPattern = /(?:^|\/)(-Users-[^/]+)(?:\/|$)/;
const slugMatchers = [...KNOWN_REPOS]
  .sort((a, b) => b.length - a.length)
  .map((repo) => ({
    repo,
    regex: new RegExp(
      `^-Users-[^-]+-(?:(?:Desktop-)?Gits-|-(?:t3|config-superpowers)-worktrees-)${repo.replace(/[^a-z0-9-]/gi, "-")}(-|$)`,
      "i",
    ),
  }));

export function repoFromSlug(path: string): string {
  const slug = slugPattern.exec(path)?.[1];
  if (!slug) return "(other)";
  for (const { repo, regex } of slugMatchers) {
    if (regex.test(slug)) return repo;
  }
  return "(other)";
}

/** Exact TS twin of ClickHouse `tokenlayer_repo(context_cwd, if(recorded_cwds = 0, path, ''))`. */
export function resolveProject(cwd: string, path: string, hasAnyCwd: boolean): string {
  if (cwd) return repoFromCwd(cwd);
  return hasAnyCwd ? "(other)" : repoFromSlug(path);
}
