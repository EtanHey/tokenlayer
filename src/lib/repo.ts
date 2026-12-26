/** Slugs are lossy. Only these canonical names may be recovered without a recorded cwd. */
export const KNOWN_REPOS = [
  'golems', 'orchestrator', 'brainlayer', 'voicelayer', 'tokenlayer', 'skill-creator',
  'cmuxlayer', 'narrationlayer', 'etanheyman.com', 'jobRadarCoach', 't3code',
  'CLIProxyAPI', 'helium', 'golems-rig', 'golems-adash-tests', 'VoiceLayer-Lab',
];

// Extracted from archaeology's repoHint. Order preserves the enclosing Gits repo.
const cwdPatterns = [
  /^\/Users\/[^/]+\/(?:Desktop\/)?[Gg]its\/([^/]+)/,
  // T3 keeps worktrees at `<repo>/<worktree>` or, newer, `Gits/<worktree>/<repo>`. A bare `Gits/<worktree>` names no
  // repo: the first branch matches it without a capture. No lookahead, because ClickHouse runs this pattern too (RE2).
  /^\/Users\/[^/]+\/\.t3\/worktrees\/(?:[Gg]its(?:\/[^/]*)?\/*$|(?:[Gg]its\/[^/]+\/)?([^/]+))/,
  /^\/Users\/[^/]+\/\.config\/superpowers\/worktrees\/([^/]+)/,
  /\/m1-lanes\/rigs\/([^/]+?)(?:-slot[12])?(?:\/|$)/,
];
/** Folders in T3's newer layout. The former rule filed all of them under a project called `Gits`. */
const formerGitsPattern = /^\/Users\/[^/]+\/\.t3\/worktrees\/[Gg]its(?:\/|$)/;
const slugPattern = /(?:^|\/)(-Users-[^/]+)(?:\/|$)/;
const repoSuffix = /\.noindex$/i;
/**
 * T3's newer layout is left out on purpose: its slugs stay `(other)`, where their days are already stored. Only days
 * stored under `Gits` can move (usage-daily/plan.ts); naming the repo here would count these tokens in both places.
 * Marked pure so that the shipper's bundle, which never reads slugs, leaves the table out.
 */
const slugRepos = /* @__PURE__ */ (() => {
  const root = '^-Users-[^-]+-(?:(?:Desktop-)?Gits-|-(?:t3|config-superpowers)-worktrees-)';
  return [...KNOWN_REPOS].sort((a, b) => b.length - a.length).map(repo => {
    const pattern = `${root}${repo.replace(/[^a-z0-9-]/gi, '-')}(-|$)`;
    return { repo, pattern, regex: new RegExp(pattern, 'i') };
  });
})();

/** Pure lexical attribution, independent of the machine's filesystem. */
export function repoFromCwd(cwd: string): string {
  for (const regex of cwdPatterns) {
    const repo = regex.exec(cwd)?.[1];
    if (repo) return repo.replace(repoSuffix, '');
  }
  return '(other)';
}

/** For a session with no recorded cwd on any line: the known repo its Claude project slug names. */
export function repoFromSlug(path: string): string {
  const slug = slugPattern.exec(path)?.[1];
  return (slug && slugRepos.find(({ regex }) => regex.test(slug))?.repo) || '(other)';
}

/** Empty means absent evidence to archaeology. */
export function repoHint(cwd: string): string {
  const repo = repoFromCwd(cwd);
  return repo === '(other)' ? '' : repo;
}

// SQL is generated from the same patterns and canonical names, never hand-copied into a view.
export const sqlString = (s: string) => `'${s.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
const slugSQL = (path: string) => `extract(${path}, ${sqlString(slugPattern.source)})`;
/** The whole rule as one SQL expression over a cwd and a path (empty path: no slug fallback). */
export function repoSQL(cwd: string, path: string): string {
  const extracts = cwdPatterns.map(pattern => `nullIf(extract(${cwd}, ${sqlString(pattern.source)}), '')`);
  const matches = slugRepos.flatMap(({ repo, pattern }) => [`match(${slugSQL(path)}, ${sqlString('(?i)' + pattern)})`, sqlString(repo)]);
  return `if(${cwd} != '', replaceRegexpOne(coalesce(${extracts.join(', ')}, '(other)'), ${sqlString(`(?${repoSuffix.flags})${repoSuffix.source}`)}, ''), multiIf(${matches.join(', ')}, '(other)'))`;
}
/** Whether the former rule filed this cwd under `Gits`. */
export const formerGitsSQL = (cwd: string) => `match(${cwd}, ${sqlString(formerGitsPattern.source)})`;
/**
 * The functions schema/006's view copies in when it is created; nothing reads them afterwards.
 * `_v2`, because older releases' rollups call `tokenlayer_repo` on every run and would count a day's tokens under both its
 * old and its new project if that function changed under them. The rollup now carries `repoSQL` itself, so the rule and
 * the guard in usage-daily/plan.ts always change together.
 */
export function repoFunctionsSQL(): string[] {
  return [
    `CREATE OR REPLACE FUNCTION tokenlayer_project_slug AS path -> ${slugSQL('path')}`,
    `CREATE OR REPLACE FUNCTION tokenlayer_repo_v2 AS (cwd, path) -> ${repoSQL('cwd', 'path')}`,
  ];
}
