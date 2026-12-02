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

/**
 * A worktree folder named after its repo counts as that repo: `cmuxlayer.wt`, `narrationlayer-wt` and `tokenlayer-slot2`
 * are all worktree homes (the names the daily history holds), so their tokens belong to `cmuxlayer`, `narrationlayer`
 * and `tokenlayer`. Only these explicit worktree markers fold. A `repo-branch` sibling folder (`brainlayer-p0-datapipe`)
 * stays as it is, because a real repo can be named that way too (`golems-rig`, `golems-dashboard`).
 * One pattern feeds both this function and WORKTREE_FOLD_SQL, so the rollup (SQL) and the backfill (TS) agree.
 */
const WORKTREE_SUFFIX = "([.]wt|-wt|-slot[0-9]+)$";
const worktreeSuffix = new RegExp(WORKTREE_SUFFIX);
export function foldWorktree(project: string): string {
  const repo = project.replace(worktreeSuffix, "");
  return repo === "" ? project : repo;
}
/** The SQL twin of foldWorktree, wrapped around a project expression. */
export const foldWorktreeSQL = (expr: string) =>
  `if(replaceRegexpOne(${expr}, '${WORKTREE_SUFFIX}', '') = '', ${expr}, replaceRegexpOne(${expr}, '${WORKTREE_SUFFIX}', ''))`;

/** The project a recorded cwd belongs to: its repo, with a worktree folder folded into the repo it is named after. */
export const projectFromCwd = (cwd: string) => foldWorktree(repoFromCwd(cwd));

/** Exact TS twin of the rollup's project: `foldWorktreeSQL(tokenlayer_repo(context_cwd, if(recorded_cwds = 0, path, '')))`. */
export function resolveProject(cwd: string, path: string, hasAnyCwd: boolean): string {
  if (cwd) return projectFromCwd(cwd);
  return hasAnyCwd ? "(other)" : repoFromSlug(path);
}
