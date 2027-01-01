import { repoFromCwd, repoFromSlug } from "../lib/repo";

export { repoFromSlug };

const PROJECT_HOMES = [
  "brainlayer", "voicelayer", "mcplayer", "tokenlayer", "skill-creator", "cmuxlayer", "narrationlayer",
  "golems", "t3layer", "t3code", "golems-dashboard", "golems-rig", "mcplayer-proxy", "t3code-redesign-mock",
].sort((a, b) => b.length - a.length);

/** Read time only. Changing a rollup key would leave the old row beside its replacement and count both. */
export function displayProject(name: string): string {
  if (name.startsWith("wt-t3-") && name.length > "wt-t3-".length) return "t3code";
  return PROJECT_HOMES.find(home => name === home || name.startsWith(home + "-")) ?? name;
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

/** Exact TS twin of the rollup's project: `foldWorktreeSQL(repoSQL(context_cwd, if(recorded_cwds = 0, path, '')))`. */
export function resolveProject(cwd: string, path: string, hasAnyCwd: boolean): string {
  if (cwd) return projectFromCwd(cwd);
  return hasAnyCwd ? "(other)" : repoFromSlug(path);
}
