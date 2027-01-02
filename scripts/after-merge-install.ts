#!/usr/bin/env bun
// After the Friday stack merges: every install step on both Macs, in the order the receipts need, for one commit on
// main. Dry run by default: it reads state and prints every step, command, check and rollback, and changes nothing.
//   heavy-run --lane tokenlayer-install -- bun scripts/after-merge-install.ts --commit <full or short hex sha on origin/main> [--apply] [--clickhouse-window]
// --apply runs the steps on the M1 (here) and the M4 (ssh macbook-pro). Each step skips when it is already in place,
// checks itself after it runs, and the first failure stops the run and prints the rollback for every step it changed.
// docs/after-merge-install.md lists where each step and its order come from. R12's repartition is not here: own window.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export type Mac = 'm1' | 'm4';
/** probe: read-only (the only kind a dry run sends); apply: changes something; verify: read-only check after apply. */
export type Kind = 'probe' | 'apply' | 'verify';
export type Result = { code: number; out: string };
/** id: the step the call belongs to, or 'lock' for the M1 heavy lock. */
export type Exec = (mac: Mac, script: string, kind: Kind, id: string) => Promise<Result>;

export type Step = {
  id: string;
  mac: Mac;
  title: string;
  /** The receipts this step and its place in the order come from. */
  from: string;
  /** Steps that must have run first; the plan is checked against these. */
  after: string[];
  /** Read-only. Exit 0: already in place, so apply is skipped (the check still runs). */
  done?: string;
  /** Read-only evidence required to reuse this commit's marker. */
  markerValid?: string;
  /** Refuse to reload a running interval job before touching its files. */
  idleJob?: string;
  /** Run-specific evidence written before the first possible job change. */
  started?: string;
  /** Read-only. Its output is handed to verify and rollback as $BEFORE (a PID, a run count, the old pin). */
  capture?: string;
  apply: string[];
  /** Read-only. Exit 0: the step is in place. */
  verify: string;
  /** What verify proves, in words, for the dry-run listing. */
  checks: string;
  /** A second read-only check that runs on another Mac (the M4 ship's heartbeat lands in the M1's ClickHouse). */
  health?: { mac: Mac; script: string; checks: string; afterRestart?: string };
  /** Printed, never run. $BEFORE is replaced with what capture read. */
  rollback: string;
};

export type Options = { sha: string; stamp: string; clickhouse: string; clickhouseWindow?: boolean };

const LANE = 'tokenlayer-after-merge';
const job = (name: string) => `com.tokenlayer.${name}`;
// Run the rollback-aware copy even if the checkout has since moved. A failed
// first install may not have finished copying it, so retain the checkout route.
const restorePin = (sha: string) => `if [[ -f "$TL/app/${sha}/scripts/deploy/ship-rollback.ts" ]]; then /opt/homebrew/bin/bun "$TL/app/${sha}/scripts/deploy/pin.ts" use $BEFORE --restart com.tokenlayer.ship; else ~/Gits/tokenlayer/scripts/deploy/setup.sh use $BEFORE; fi`;
/** A made-up home folder for checking the live repo rule. */
const SAMPLE_HOME = '/Users/synthetic';
/** FOLDERS_READY_SQL of src/lib/session-folders.ts, written out: this file runs alone and imports nothing from the repo. */
const FOLDERS_READY = "(SELECT count() > 0 FROM tokenlayer.session_folder_days WHERE day = toDate(0) AND session_id = '' AND folder = "
  + "(SELECT toString(uuid) FROM system.tables WHERE database = 'tokenlayer' AND name = 'mv_session_folder_days'))";

const FULL = /^[0-9a-f]{40}$/;
/** The run's values go into bash on both Macs: refuse anything but a full SHA and a plain stamp before a script exists. */
function assertOptions(o: Options) {
  if (!FULL.test(o.sha)) throw Error(`not a full commit SHA: ${JSON.stringify(o.sha)}`);
  if (!/^\d{8}T\d{6}Z$/.test(o.stamp)) throw Error(`bad stamp: ${JSON.stringify(o.stamp)}`);
}

/**
 * --commit as typed (full or short hex only) to the full commit SHA, with git's argv, never a shell. Anything else,
 * a name, an option, a tree or an unknown object, is refused. Runs before any script is built, dry run included.
 */
export function resolveCommit(repo: string, input: string) {
  if (!/^[0-9a-f]{7,40}$/.test(input)) throw Error(`--commit takes a full or short hex SHA, not ${JSON.stringify(input)}`);
  const r = spawnSync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${input}^{commit}`], { encoding: 'utf8' });
  const sha = r.stdout.trim();
  if (r.status !== 0 || !FULL.test(sha)) throw Error(`--commit ${input} is not a commit here (fetch first)`);
  return sha;
}

/** Shared bash for every script on either Mac. Secrets are only ever read inside a subshell, never printed. */
export function prelude(mac: Mac, o: Options) {
  assertOptions(o);
  return [
    'set +x',
    'set +v',
    'unset BASH_ENV ENV; export -n SHELLOPTS BASHOPTS',
    'set -euo pipefail',
    'export PATH=/opt/homebrew/bin:$HOME/.bun/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    `S=${quote(o.sha)}; MAC=${mac}`,
    'REPO=$HOME/Gits/tokenlayer; TL=$HOME/.config/tokenlayer; APP=$TL/app/$S; CUR=$TL/app/current',
    `LA=$HOME/Library/LaunchAgents; D=gui/$(id -u); B=$TL/backups/after-merge-${quote(o.stamp)}; MARK=$TL/after-merge/$S`,
    `CH="$HOME"/${quote(o.clickhouse)}`,
    `root_ready() {
  [[ $(git -C "$REPO" symbolic-ref -q HEAD) == refs/heads/main ]] || { echo "root checkout is not on main"; return 1; }
  git -C "$REPO" diff --cached --quiet HEAD && git -C "$REPO" diff --quiet HEAD || {
    echo "root checkout has local changes"; return 1
  }
}`,
    // Reader (capped) login unless a second env file is named; clickhouse-writer.env sets the writer.
    'chq() { ( set +x; set -a; . "$TL/clickhouse.env"; [[ -n ${2:-} ]] && . "$TL/$2"; set +a; "$CH" client --port 19000 --user "$CLICKHOUSE_USER" -q "$1" ); }',
    // One top-level field of a loaded job (pid, runs, state, program, "last exit code"); empty when not loaded.
    'lf() { launchctl print "$D/$1" 2>/dev/null | sed -n "s/^\t$2 = //p" | head -1 || true; }',
    // Wait up to $1 seconds for a condition.
    `within() {
  local n=$1; shift
  # Timed probes get the remaining budget, including time spent in previous requests.
  if [[ $1 == -every ]]; then
    local interval=$2 end=$((SECONDS + n)) left
    shift 2
    while (( (left = end - SECONDS) > 0 )); do
      "$@" "$left" && return 0
      left=$((end - SECONDS))
      (( left > 0 )) || break
      sleep "$((left < interval ? left : interval))"
    done
    return 1
  fi
  for ((i = 0; i < n; i += 5)); do "$@" && return 0; sleep 5; done; "$@"
}`,
    // Share one sleep budget across the read-only probe, apply entry and final reload check.
    // Use the run-check windows, collector join, Git timeout, restart or query limits.
    `idle_waited=0
wait_idle() {
  local limit
  case "$1" in
    com.tokenlayer.usage) limit=90 ;;
    com.tokenlayer.ratchet-live) limit=300 ;;
    com.tokenlayer.agy-quota) limit=35 ;;
    com.tokenlayer.modelcheck) limit=30 ;;
    com.tokenlayer.hubupdate|com.tokenlayer.usage-daily) limit=60 ;;
    *) return 2 ;;
  esac
  wait_idle_for "$1" "\${2:-}" "$limit"
}
wait_idle_for() {
  local limit=$3 reason
  until interval_sample "$1" idle; do
    case $? in
      1) reason="is running" ;;
      *) reason="could not be inspected" ;;
    esac
    if (( idle_waited >= limit )); then
      echo "$1: waited $idle_waited s"
      echo "$1 $reason: reload skipped"
      return 1
    fi
    sleep 5
    idle_waited=$((idle_waited + 5))
  done
  if [[ \${2:-} == probe ]]; then echo "$idle_waited"
  elif [[ \${2:-} != quiet && $idle_waited -gt 0 ]]; then echo "$1: waited $idle_waited s"; fi
}`,
    // Sample all fields together: drain can exit between two prints. Compare runs within this
    // observation window because bootout/bootstrap resets the count. Ignore nested state fields.
    `keepalive_ok() {
  local t snapshot pid runs state code signaled first_runs= seen_pid= seen_at=
  for ((t=0; t<=60; t+=5)); do
    (( t == 0 )) || sleep 5
    snapshot=$(launchctl print "$D/$1" 2>/dev/null) || continue
    [[ $snapshot == *"$CUR/"* ]] || continue
    IFS='|' read -r pid runs state code signaled <<<"$(awk -F ' = ' '
      $1 == "\\tpid" { pid=$2 }
      $1 == "\\truns" { runs=$2 }
      $1 == "\\tstate" { state=$2 }
      $1 == "\\tlast exit code" { code=$2 }
      $1 == "\\tlast terminating signal" { signaled=1 }
      END { print pid "|" runs "|" state "|" code "|" signaled }
    ' <<<"$snapshot")"
    if [[ -z $seen_pid && $pid =~ ^[1-9][0-9]*$ && ( $APPLIED == 0 || $pid != "$BEFORE" ) ]]; then
      seen_pid=$pid
      seen_at=$t
    fi
    # The last exit can predate the restart. Only judge it once another run has started.
    if [[ $runs =~ ^[0-9]+$ ]]; then
      [[ -n $first_runs ]] || first_runs=$runs
      if (( runs > first_runs )); then
        if [[ -n $signaled || ( -n $code && $code != 0 && $code != "(never exited)" ) ]]; then return 1; fi
        if [[ -n $seen_pid && $state == xpcproxy && $code == 0 ]]; then return 0; fi
      fi
    fi
    if [[ -n $seen_pid && $pid == "$seen_pid" && $state == running ]] && (( t - seen_at >= 10 )); then return 0; fi
  done
  return 1
}`,
    'plist_stale() { grep -Eq "<string>($REPO|$TL/app/[[:xdigit:]]{40})(/|</string>)" "$1"; }',
    // Job $1's live plist is what the pinned tree renders (or drift-ignore lists it). Drift on other jobs does not count here.
    'drift_ok() { local out; out=$("$APP/scripts/deploy/setup.sh" drift $MAC 2>&1 || true); grep -Eq "^(ok|--) +$1(:|$)" <<<"$out"; }',
    // Job $1's own result in that scan: ok, -- (ignored) or DRIFT. Empty when the scan stopped before naming the job.
    'drift_state() { local out; out=$("$APP/scripts/deploy/setup.sh" drift $MAC 2>&1 || true); sed -nE "s/^(ok|--|DRIFT) +$1(:.*)?$/\\1/p" <<<"$out"; }',
    // A starting job can have its new count and the previous exit before it has a PID.
    `interval_sample() {
  local snapshot rc
  if [[ $2 == idle ]]; then
    # Match inspectService's two absent-service results. Retry other failures within the idle budget.
    snapshot=$(launchctl print "$D/$1" 2>&1) || {
      rc=$?
      if (( rc == 113 )) || { (( rc == 1 )) && grep -Eq '^Could not find service([[:space:]]|$)' <<<"$snapshot"; }; then return 0; fi
      return 2
    }
  else
    snapshot=$(launchctl print "$D/$1" 2>/dev/null) || return 1
  fi
  awk -F ' = ' -v mode="$2" -v before="\${3:-0}" '
    $1 == "\\tprogram" && $2 == "/opt/homebrew/bin/bun" { bun=1 }
    $1 == "\\truns" && $2 ~ /^[[:space:]]*[0-9]+$/ { runs=$2+0; counted=1 }
    $1 == "\\tlast exit code" && $2 == "0" { ok=1 }
    $1 == "\\tlast terminating signal" { signaled=1 }
    $1 == "\\tpid" || ($1 == "\\tstate" && ($2 == "xpcproxy" || $2 == "running")) { busy=1 }
    END {
      if (mode == "idle") exit busy+0
      if (!counted) exit 1
      if (mode == "baseline") { print runs; exit 0 }
      exit !((mode == "fresh" || bun) && runs > before && ok && !busy && !signaled)
    }' <<<"$snapshot"
}
fresh_runs() { [[ $2 =~ ^[0-9]+$ ]] && interval_sample "$1" fresh "$2"; }
ran_ok() { interval_sample "$1" loaded; }`,
    // Health runs on M1 after the new PID check on either Mac (and after /ping for a store restart).
    // Freeze the store's clock once, even if we have to retry the first read. No shared backup folder.
    `beat_ok() {
  local now result
  if (( APPLIED )) && [[ -z $since ]]; then
    now=$(chq "SELECT toUnixTimestamp64Milli(now64(3))") || return 1
    [[ $now =~ ^[0-9]+$ ]] || return 1
    since=" AND ingested_at > fromUnixTimestamp64Milli($now)"
  fi
  result=$(chq "SELECT argMax(result, ingested_at) FROM tokenlayer.ship_heartbeat WHERE machine = '$1' AND ingested_at > now() - 120$since") || return 1
  [[ $result == ok ]]
}
wait_beat() {
  local since=
  if (( APPLIED )); then within 300 beat_ok "$1"; else within 120 beat_ok "$1"; fi
}`,
    // Rollback can be printed even for a failed apply. Publish only a complete copy.
    `backup() {
  local dest="$B/\${1##*/}" tmp
  tmp=$(mktemp "$dest.XXXXXX") || return 1
  if cp -p "$1" "$tmp" && cmp -s "$1" "$tmp" && mv -f "$tmp" "$dest"; then return 0; fi
  echo "Could not back up $1" >&2
  rm -f "$tmp"
  return 1
}`,
    'ping_ok() { curl -fsS -m 5 http://127.0.0.1:8123/ping >/dev/null; }',
    // The M4's private thread-title file landed on this Mac: non-empty, mode 600, written in the last 11 min (it sends at most every 10).
    'm4_titles_ok() { local f="$HOME/.config/tokenlayer/threads-m4.json"; [[ -s $f && $(stat -f %Lp "$f") == 600 ]] && (( $(date +%s) - $(stat -f %m "$f") < 660 )); }',
  ].join('\n');
}

/**
 * keepalive: repoint checkout and fixed release paths, then restart (a pin flip alone does not reach a running daemon).
 * interval: a scheduled job, rendered again from its template whenever the installed plist differs.
 * optional: an interval job that is skipped where it is not installed.
 */
function launchJob(o: Options, mac: Mac, name: string, extra: Partial<Step> & { from: string; title: string; after: string[] }, mode: 'keepalive' | 'interval' | 'optional' = 'keepalive'): Step {
  const label = job(name);
  const drain = name === 'drain';
  const restart = `launchctl kickstart -k "$D/${label}"`;
  const interval = mode !== 'keepalive';
  const plist = `"$LA/${label}.plist"`;
  const absent = mode === 'optional' ? `[[ ! -e ${plist} ]]` : undefined;
  const current = interval ? `drift_ok ${name}` : `[[ -r ${plist} ]] && grep -Fq "<string>$CUR/" ${plist} && ! plist_stale ${plist}`;
  const reload = `/opt/homebrew/bin/bun -e "import { replaceService } from '$APP/scripts/deploy/launchd.ts'; await replaceService('${label}', '$LA/${label}.plist')"`;
  return {
    id: `${mac}-${name}`,
    mac,
    done: absent,
    idleJob: interval ? label : undefined,
    markerValid: current,
    capture: interval ? `echo $(lf ${label} runs)` : `echo $(lf ${label} pid)`,
    apply: [
      'mkdir -m 700 -p "$B"',
      `backup ${plist}`,
      drain ? `if plist_stale ${plist}; then action=repoint; else action=restart; fi; begin_change; /opt/homebrew/bin/bun "$APP/scripts/deploy/jobs.ts" drain "$action"` :
        // setup.sh reloads what it renders. Reload an unchanged plist too: an earlier run may have stopped before its reload.
        // But not while the job is running: the bootout would kill that run (for hubupdate, perhaps mid-upgrade).
        // A scan that failed before naming this job says nothing about its plist: stop, never render on a guess.
        interval ? `state=$(drift_state ${name}); if [[ -z $state ]]; then echo "no drift result for ${name}: job left alone (setup.sh drift ${mac} shows why)"; exit 1; fi; wait_idle ${label} || exit 1; begin_change; if [[ $state == DRIFT ]]; then "$APP/scripts/deploy/setup.sh" ${name} ${mac}; else ${reload}; fi` :
        `begin_change; if plist_stale ${plist}; then /opt/homebrew/bin/bun "$APP/scripts/deploy/pin.ts" repoint ${plist}; plutil -lint ${plist}; ${reload}; else ${restart}; fi`,
    ],
    verify: (absent ? `${absent} && exit 0\n` : '') + [
      current,
      // modelcheck names the pin only as its working directory, with no path after it.
      interval ? `grep -Fq "$CUR" <<<"$(launchctl print "$D/${label}")"` : `keepalive_ok ${label}`,
    ].join(' && '),
    checks: `${absent ? 'if installed, ' : ''}${interval ? 'plist matches its template and launchd uses' : 'plist and launchd use'} app/current${interval ? '' : ', new PID after restart, running or cleanly respawning within 60 s'}`,
    rollback: drain ? `cp -p "$B/${label}.plist" "$LA/" && /opt/homebrew/bin/bun "$TL/app/${o.sha}/scripts/deploy/jobs.ts" drain reload` :
      name === 'ship' ? `/opt/homebrew/bin/bun "$TL/app/${o.sha}/scripts/deploy/pin.ts" restore-ship "$B/${label}.plist"` :
      `cp -p "$B/${label}.plist" "$LA/" && launchctl bootout "$D/${label}"; launchctl bootstrap "$D" "$LA/${label}.plist"   # restore previous paths`,
    ...extra,
  };
}

/**
 * A rollup from before T3's newer worktree layout was known files their tokens under `Gits` again, beside the repo they
 * have moved to. So every rollback stops this job and leaves it stopped. `disable` keeps it so after a login, when
 * launchd loads whatever is in LaunchAgents. An echo, not a comment: it is said when it matters, and zsh takes a pasted
 * `# …` as arguments.
 */
const ROLLUP = `"$D/${job('usage-daily')}"`;
const STOP_ROLLUP = `launchctl disable ${ROLLUP}; launchctl bootout ${ROLLUP} 2>/dev/null`;
// A command that fails proves nothing, so each check needs its list to be read first. `print` stays as a second look in
// this login's domain: over ssh, `list` can show another one.
const ROLLUP_DISABLED = `grep -Eq '"${job('usage-daily')}" => (disabled|true)'`;
const ROLLUP_ENABLED = `off=$(launchctl print-disabled "$D") && ! ${ROLLUP_DISABLED} <<<"$off"`;
const ROLLUP_STAYS_AWAY = `off=$(launchctl print-disabled "$D") && ${ROLLUP_DISABLED} <<<"$off" && jobs=$(launchctl list) && ! grep -Fq ${job('usage-daily')} <<<"$jobs" && ! launchctl print ${ROLLUP} >/dev/null 2>&1`;
const KEEP_ROLLUP_STOPPED =`echo "Keep ${job('usage-daily')} stopped until the pinned release has tokenlayer_repo_v2 in src/lib/repo.ts: an older one counts moved tokens twice. The next install starts it again; by hand: launchctl enable $D/${job('usage-daily')} && ~/Gits/tokenlayer/scripts/deploy/setup.sh usage-daily"`;

/** The scheduled rollup. This installer's commit knows the newer layout, so it may start a job that a rollback stopped. */
function rollupJob(o: Options): Step {
  const s = launchJob(o, 'm1', 'usage-daily', { title: 'scheduled rollup on the pinned release', from: 'docs/after-merge-install.md', after: ['m1-schema'] }, 'interval');
  return {
    ...s,
    // Loaded is not enough: a job that is also disabled is gone after the next login.
    markerValid: `${s.markerValid} && launchctl print ${ROLLUP} >/dev/null 2>&1 && ${ROLLUP_ENABLED}`,
    apply: [`begin_change; launchctl enable ${ROLLUP}`, ...s.apply],
    verify: `${s.verify} && ${ROLLUP_ENABLED}`,
    checks: `${s.checks}; launchd does not list it as disabled`,
    rollback: `${STOP_ROLLUP}; cp -p "$B/${job('usage-daily')}.plist" "$LA/"; ${KEEP_ROLLUP_STOPPED}`,
  };
}

/** Build one bundle from the pinned tree; replace the installed one only when it differs, keeping the old in backups. */
function bundle(o: Options, mac: Mac, name: string, entry: string, extra: { from: string; title: string; after: string[] }): Step {
  const live = `$TL/bin/${name}.js`;
  const titles = '$TL/bin/threads-m4.js';
  const withTitles = name === 'usage';
  const label = job(name);
  const receipt = `"$MARK/${mac}-${name}-bundle.sha256"`;
  const digest = (built: boolean) => (withTitles ? [name, 'threads-m4'] : [name])
    .map(n => `shasum -a 256 < "$TL/bin/${built ? `.${n}.js.new` : `${n}.js`}"`).join(' && ');
  return {
    id: `${mac}-${name}-bundle`,
    mac,
    markerValid: `[[ -s ${receipt} ]] && actual=$(${digest(false)}) && [[ $actual == "$(cat ${receipt})" ]]`,
    apply: [
      'mkdir -m 700 -p "$B"',
      `(cd "$APP" && /opt/homebrew/bin/bun build ${entry} --target=bun --outfile "$TL/bin/.${name}.js.new")`,
      ...(withTitles ? [
        '(cd "$APP" && /opt/homebrew/bin/bun build src/usage/m4-main.ts --target=bun --outfile "$TL/bin/.threads-m4.js.new")',
      ] : []),
      `{ ${digest(true)}; } > ${receipt} || exit 1`,
      // Back up both files before replacing either one.
      `if cmp -s "$TL/bin/.${name}.js.new" "${live}"; then changed=0; else changed=1; if [[ -e "${live}" || -L "${live}" ]]; then backup "${live}"; fi; fi`,
      ...(withTitles ? [
        `if [[ -e "${titles}" || -L "${titles}" ]]; then backup "${titles}"; fi`,
        `begin_change; mv -f "$TL/bin/.threads-m4.js.new" "${titles}"`,
      ] : []),
      `if (( changed )); then begin_change; mv "$TL/bin/.${name}.js.new" "${live}"; else rm "$TL/bin/.${name}.js.new"; echo "${name}.js unchanged"; fi`,
      // Exclude every run started through this sample, even one just after the rename.
      `interval_sample ${label} baseline > "$B/${label}.runs" || exit 1`,
      `if (( changed )); then launchctl kickstart "$D/${label}"; fi`,
      `shasum -a 256 "${live}" | cut -c1-16`,
    ],
    // StartInterval 60: a run after the install must exit 0 within 90 s, whether or not the bundle changed.
    verify: `[[ $APPLIED == 0 ]] || within 90 fresh_runs ${label} "$(cat "$B/${label}.runs")"`,
    checks: 'bundle built from the pinned tree is the installed one; a launchd run after it exits 0',
    rollback: (withTitles ? `if [[ -f "$B/threads-m4.js" ]]; then cp -p "$B/threads-m4.js" "${titles}"; fi; ` : '') +
      `[[ -f "$B/${name}.js" ]] && cp -p "$B/${name}.js" "${live}" && launchctl kickstart -k "$D/${label}"`,
    ...extra,
  };
}

/**
 * setup.sh drift from the pinned tree (a dry run before the pin falls back to this checkout, and says so). Exit 1 with
 * DRIFT lines is drift; any other failure (no tree, a crash) fails too. Outside a ClickHouse window its plist stays on
 * the checkout (R10), so with allowClickhouse that drift, and only that, passes.
 */
export function drift(mac: Mac, allowClickhouse: boolean) {
  return [
    'tree=$APP; [[ -d $tree ]] || { [[ -f $SELF/scripts/deploy/jobs.ts ]] || { echo "no pinned tree yet: drift runs after the pin"; exit 3; }; tree=$SELF; echo "(no pin yet: drift rendered by $SELF)"; }',
    `set +e; out=$("$tree/scripts/deploy/setup.sh" drift ${mac} 2>&1); rc=$?; set -e; echo "$out"`,
    '(( rc == 0 )) && exit 0',
    allowClickhouse
      ? `(( rc == 1 )) && grep -q '^DRIFT clickhouse:' <<<"$out" && [[ $(grep '^DRIFT ' <<<"$out" | grep -vc '^DRIFT clickhouse:' || true) == 0 ]] && echo "only clickhouse drifts: it waits for its window (R10)"`
      : 'exit 1',
  ].join('\n');
}

// Wait for the last run before bootout. Move the plist only after launchd confirms absence,
// so an interrupted retirement can resume or bootstrap from the original path before drift.
const forecast = job('forecast');
const listed = `grep -Eq '[[:space:]]com[.]tokenlayer[.]forecast$' <<<"$jobs"`;
const unloaded = `jobs=$(launchctl list) && ! ${listed} && ! launchctl print "$D/${forecast}" >/dev/null 2>&1`;
const retired = `[[ ! -e "$LA/${forecast}.plist" ]] && ${unloaded}`;

/** The steps, in the order they run. Every M1 step runs here; every M4 step over ssh macbook-pro. */
export function plan(o: Options): Step[] {
  return buildPlan(o, '');
}

function buildPlan(o: Options, attempt: string): Step[] {
  // Only the read-only preview retains the historical example. An apply never selects by mtime.
  const xml = attempt ? `"$B/config-${attempt}/clickhouse.xml"` : '"$(ls -t ~/.config/tokenlayer/backups/clickhouse.xml.* | head -1)"';
  const checkoutDone = 'root_ready && [[ $(git -C "$REPO" rev-parse HEAD) == "$S" ]]';
  const snapshot = 'diff -rq -x node_modules -x .tokenlayer-commit "$APP" "$TL/ratchet-live" >/dev/null';
  const ratchetLoaded = '[[ -f "$MARK/m1-ratchet-live.loaded" && $(lf com.tokenlayer.ratchet-live program) == /opt/homebrew/bin/bun ]]';
  const steps: Step[] = [
    // ── Preflight: read-only, before anything changes ──
    {
      id: 'm1-commit', mac: 'm1', title: 'the commit is a full SHA on origin/main', from: 'R10 §4 A (pin a main SHA)', after: [],
      apply: [],
      verify: '[[ $S =~ ^[0-9a-f]{40}$ ]] && git -C "$SELF" cat-file -e "$S^{commit}" && git -C "$SELF" merge-base --is-ancestor "$S" origin/main && root_ready',
      checks: 'full SHA on origin/main (fetch first), root on main with no tracked changes', rollback: '',
    },
    {
      id: 'm4-reachable', mac: 'm4', title: 'the M4 answers over ssh', from: 'R2 §2 (same ssh options)', after: [],
      apply: [], verify: 'echo "reachable; booted $(sysctl -n kern.boottime | sed "s/.*} //")" && root_ready',
      checks: 'ssh exits 0, root on main with no tracked changes', rollback: '',
    },
    // ── Code on disk: root checkouts at S, then the pinned release (nothing runs it until a job is repointed) ──
    ...(['m1', 'm4'] as const).map((mac): Step => ({
      id: `${mac}-checkout`, mac, title: 'root checkout fast-forwarded to the commit', from: 'Sol brief §5 (pull the root checkout), R10 §4 A', after: ['m1-commit', 'm4-reachable'],
      done: checkoutDone, markerValid: checkoutDone,
      capture: 'git -C "$REPO" rev-parse HEAD',
      apply: [
        'git -C "$REPO" fetch -q origin',
        'root_ready',
        'git -C "$REPO" merge --ff-only "$S"',
      ],
      verify: checkoutDone, checks: 'HEAD is the commit, on main with no tracked changes',
      rollback: 'git -C ~/Gits/tokenlayer reset --keep $BEFORE   # only until the jobs leave the checkout',
    })),
    ...(['m1', 'm4'] as const).map((mac): Step => ({
      id: `${mac}-pin`, mac, title: 'pinned release app/<sha>, current flipped', from: 'R10 §4 A', after: [`${mac}-checkout`],
      done: '[[ $(readlink "$CUR") == "$S" && $(cat "$APP/.tokenlayer-commit") == "$S" ]]',
      capture: 'readlink "$CUR" || echo none',
      apply: ['"$REPO/scripts/deploy/setup.sh" pin "$S"'],
      verify: '[[ $(readlink "$CUR") == "$S" && $(cat "$APP/.tokenlayer-commit") == "$S" ]]', checks: 'current → <sha>, marker matches',
      // Only the M1 runs the rollup.
      rollback: mac === 'm4' ? `[[ $BEFORE == none ]] || { ${restorePin(o.sha)}; }` :
        `[[ $BEFORE == none ]] || { ${STOP_ROLLUP}; if ${ROLLUP_STAYS_AWAY}; then ${restorePin(o.sha)} && ${KEEP_ROLLUP_STOPPED}; else echo "launchd does not confirm that ${job('usage-daily')} is both disabled and gone, so the pin was left alone. Run this line again."; fi; }`,
    })),
    // ── ClickHouse (M1): config before views (R5's views fit the cap only with the reader profile), tables before code ──
    {
      id: 'm1-clickhouse-config', mac: 'm1', title: 'clickhouse.xml from the template: reader cap, writer login, window-order read', from: 'R4, R5 §4, R6 (setup.sh config), Sol §5', after: ['m1-pin'],
      done: `[[ -d $APP ]] || exit 3; (cd "$APP" && /opt/homebrew/bin/bun -e "import { clickhouseConfig } from './scripts/deploy/deploy.ts'; import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs'; process.exit(clickhouseConfig() === readFileSync(process.env.HOME + '/.config/tokenlayer/clickhouse.xml', 'utf8') ? 0 : 1)")`,
      capture: 'chq "SELECT uptime()"',
      apply: [
        ...(attempt ? [`B="$B/config-${attempt}"; mkdir -m 700 -p "$B"; if [[ -f "$TL/clickhouse.xml" ]]; then backup "$TL/clickhouse.xml"; fi`] : []),
        '"$APP/scripts/deploy/setup.sh" config',
      ],
      verify: 'settings_ok() {\n' + [
        `[[ $(chq "SELECT getSetting('max_memory_usage')") == ${2 * 1024 ** 3} ]]`,
        '[[ $(chq "SELECT getSetting(\'max_memory_usage_for_user\')") == 5368709120 ]]',
        '[[ $(chq "SELECT getSetting(\'max_concurrent_queries_for_user\')") == 8 ]]',
        '[[ $(chq "SELECT getSetting(\'max_threads\')") == 2 ]]',
        '[[ $(chq "SELECT getSetting(\'max_bytes_before_external_group_by\')") == 536870912 ]]',
        '[[ $(chq "SELECT getSetting(\'max_bytes_before_external_sort\')") == 536870912 ]]',
        '[[ $(chq "SELECT getSetting(\'max_bytes_ratio_before_external_sort\')") == 0 ]]',
        '[[ $(chq "SELECT getSetting(\'max_temporary_data_on_disk_size_for_query\')") == 8589934592 ]]',
        '[[ $(chq "SELECT value FROM system.server_settings WHERE name=\'max_server_memory_usage\'") == 8589934592 ]]',
        '[[ $(chq "SELECT value FROM system.server_settings WHERE name=\'max_server_memory_usage_to_ram_ratio\'") == 0.25 ]]',
        '[[ $(chq "SELECT value FROM system.server_settings WHERE name=\'max_concurrent_queries\'") == 12 ]]',
        '[[ $(chq "SELECT value FROM system.server_settings WHERE name=\'mark_cache_size\'") == 268435456 ]]',
        '[[ $(chq "SELECT value FROM system.server_settings WHERE name=\'uncompressed_cache_size\'") == 67108864 ]]',
        '[[ $(chq "SELECT getSetting(\'optimize_read_in_window_order\')") == true ]]',
        '[[ $(chq "SELECT getSetting(\'max_memory_usage\')" clickhouse-writer.env) == 0 ]]',
      ].join(' &&\n') + '\n}\n' + [
        `(cd "$APP" && /opt/homebrew/bin/bun -e "import { clickhouseConfig } from './scripts/deploy/deploy.ts'; import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs'; process.exit(clickhouseConfig() === readFileSync(process.env.HOME + '/.config/tokenlayer/clickhouse.xml', 'utf8') ? 0 : 1)")`,
        'within 30 settings_ok',
        '[[ $(stat -f %Lp "$TL/clickhouse-writer.env") == 600 ]]',
        '(( $(chq "SELECT uptime()") >= ${BEFORE:-0} ))',
      ].join(' && '),
      checks: 'live file = render; within 30 s: 8 GiB server, 2 GiB reader query, window-order read, writer profile unchanged; writer env 600; no restart (uptime grew)',
      rollback: `cp -p ${xml} ~/.config/tokenlayer/clickhouse.xml && (set +x; set -a; . ~/.config/tokenlayer/clickhouse.env; set +a; "$CH" client --port 19000 --user "$CLICKHOUSE_USER" -q "SYSTEM RELOAD CONFIG")`,
    },
    {
      id: 'm4-writer-env', mac: 'm4', title: 'the M4 has the writer login env', from: 'R6 §3 M4', after: ['m4-pin', 'm1-clickhouse-config'],
      done: '[[ $(stat -f %Lp "$TL/clickhouse-writer.env") == 600 ]] && grep -qx CLICKHOUSE_USER=tokenlayer_writer "$TL/clickhouse-writer.env"',
      apply: ['"$APP/scripts/deploy/copy-password.sh" m1 clickhouse-writer.env </dev/null'],
      verify: '[[ $(stat -f %Lp "$TL/clickhouse-writer.env") == 600 ]] && grep -qx CLICKHOUSE_USER=tokenlayer_writer "$TL/clickhouse-writer.env"',
      checks: 'clickhouse-writer.env mode 600, user tokenlayer_writer (value of the password never read)', rollback: 'echo "nothing reads it until the M4 ship restarts; leave it"',
    },
    {
      id: 'm1-schema', mac: 'm1', title: 'tables 008a, 010a and 016 (each with its materialized view) and 012, the repo rule, views 006 and 009 (one file each, as tokenlayer)', from: 'J2 (#175 008a), R5 (#181), C1 (#187), R7 (#191), R2 (010a), H1 (#200 012), Sol §5', after: ['m1-clickhouse-config'],
      apply: [
        'mkdir -m 700 -p "$B"',
        // Finish both backups before changing either view. A retry keeps the first originals.
        `mkdir -m 700 -p "$MARK"
save_view() {
  local dest="$MARK/$1.sql" tmp
  [[ ! -s $dest ]] || return 0
  tmp=$(mktemp "$dest.XXXXXX")
  chq "SHOW CREATE TABLE tokenlayer.$2 FORMAT TSVRaw" > "$tmp"
  [[ -s $tmp ]] || exit 1
  mv "$tmp" "$dest"
}
save_view 006 v_session_events_context
save_view 009 v_provider_usage_compare`,
        // The repo rule (src/lib/repo.ts) before 006: a view copies a function's body when it is created.
        `(cd "$APP" && /opt/homebrew/bin/bun -e "import { repoFunctionsSQL } from './src/lib/repo.ts'; console.log(repoFunctionsSQL().join(';\\n') + ';')") > "$B/repo-functions.sql"`,
        '( set +x; set -a; . "$TL/clickhouse.env"; set +a; "$CH" client --port 19000 --user "$CLICKHOUSE_USER" --queries-file "$B/repo-functions.sql" ); echo "applied repo functions"',
        // 016 before the dashboard that reads it: the table, its view, then one read of session_events for the rows from before
        // the view. Later installs find the mark of that read and skip it.
        '( set +x; set -a; . "$TL/clickhouse.env"; set +a; /opt/homebrew/bin/bun "$APP/src/lib/session-folders.ts" )',
        // Single files, not schema:apply: that re-runs every file and migrateSessionSchema (Sol §5).
        'for f in 008a_systemone_calls 006_session_context 009_provider_usage_compare 010a_session_first_ingest 012_ship_heartbeat 017_usage_hourly; do ( set +x; set -a; . "$TL/clickhouse.env"; set +a; "$CH" client --port 19000 --user "$CLICKHOUSE_USER" --queries-file "$APP/schema/$f.sql" ); echo "applied $f"; done',
      ],
      verify: [
        '[[ $(chq "EXISTS TABLE tokenlayer.usage_hourly") == 1 ]]',
        '[[ $(chq "EXISTS TABLE tokenlayer.systemone_calls") == 1 && $(chq "EXISTS TABLE tokenlayer.ship_heartbeat") == 1 ]]',
        '[[ $(chq "EXISTS TABLE tokenlayer.session_first_ingest") == 1 && $(chq "EXISTS TABLE tokenlayer.mv_session_first_ingest") == 1 ]]',
        `[[ $(chq "SELECT ${FOLDERS_READY}") == 1 ]]`,
        'v9=$(chq "SHOW CREATE TABLE tokenlayer.v_provider_usage_compare FORMAT TSVRaw")',
        'grep -q raw_has_created_at <<<"$v9" && grep -q 7d-utilization <<<"$v9" && grep -q typesafe <<<"$v9"',
        'v6=$(chq "SHOW CREATE TABLE tokenlayer.v_session_events_context FORMAT TSVRaw")',
        // The second marker is in the view only if it was created after the repo rule knew T3's newer worktrees.
        'grep -q token_total <<<"$v6" && grep -Fq "(?:[Gg]its" <<<"$v6"',
        `[[ $(chq "SELECT concat(tokenlayer_repo_v2('${SAMPLE_HOME}/.t3/worktrees/Gits/w/repo-a', ''), ' ', tokenlayer_repo_v2('${SAMPLE_HOME}/.t3/worktrees/repo-b/w', ''), ' ', tokenlayer_repo_v2('${SAMPLE_HOME}/.t3/worktrees/Gits/w', ''))") == "repo-a repo-b (other)" ]]`,
        'chq "SELECT * FROM tokenlayer.v_provider_usage_compare LIMIT 0" && chq "SELECT * FROM tokenlayer.v_session_events_context LIMIT 0"',
      ].join(' && '),
      checks: 'all four tables and both materialized views exist, and session_folder_days is filled; 009 has R7 columns, C1 peaks from proxy_usage and J2 typesafe; 006 reads token_total and carries the repo rule for both T3 worktree layouts; both views bind',
      rollback: 'for v in 006 009; do sed "1s/^CREATE VIEW/CREATE OR REPLACE VIEW/" "$TL/after-merge/' + o.sha + '/$v.sql" | (set +x; set -a; . ~/.config/tokenlayer/clickhouse.env; set +a; "$CH" client --port 19000 --user "$CLICKHOUSE_USER" --multiquery); done   # 006.sql holds the old repo rule itself, so tokenlayer_repo_v2 can stay: nothing reads it. 008a/010a/012/016 and the 010a and 016 materialized views stay (new objects; dropping data is Etan\'s call). Only if inserts into session_events fail in mv_session_folder_days: DROP VIEW tokenlayer.mv_session_folder_days. It loses no source data, and the dashboard goes back to the full read; schema:folders brings it back',
    },
    // ── Ship code on both Macs after the heartbeat table, before the ratchet snapshot (H1's order) ──
    launchJob(o, 'm1', 'ship', {
      title: 'M1 ship on the pinned release (writer login, R8 resume, R9 retry, H1 heartbeat)', from: 'R10 §4 B, R6, R8, R9, H1 deploy steps', after: ['m1-schema'],
      health: { mac: 'm1', script: 'wait_beat m1', checks: 'an ok ship_heartbeat from m1 within 120 s if skipped', afterRestart: 'a new ok heartbeat from m1 within 300 s' },
    }),
    launchJob(o, 'm4', 'ship', {
      title: 'M4 ship on the pinned release (waits for #192/#195; writer login)', from: 'R10 §4 (M4 after #192/#195), R6 §3, R8, R9, H1', after: ['m4-pin', 'm4-writer-env', 'm1-schema'],
      health: { mac: 'm1', script: 'wait_beat m4', checks: 'an ok ship_heartbeat from m4 within 120 s if skipped', afterRestart: 'a new ok heartbeat from m4 on m1 within 300 s' },
    }),
    // ── The other M1 jobs on the checkout ──
    launchJob(o, 'm1', 'drain', { title: 'drain on the pinned release (writer login)', from: 'R10 §4 B, R6', after: ['m1-ship'] }),
    launchJob(o, 'm1', 'fable', {
      title: 'fable daemon restarted on F3/F4 code; the saved switch is kept', from: 'F3, F4, R10 §4 B, Sol §5', after: ['m1-pin'],
      // The installer never changes the switch; it checks the daemon applied the saved request (off → OFF, partition → ON).
      health: { mac: 'm1', script: `/opt/homebrew/bin/bun -e 'const s = JSON.parse(await Bun.stdin.text()); process.exit(s.applied === (s.requested?.mode === "off" ? "OFF" : "ON") ? 0 : 1)' <<<"$("$CUR/bin/tokenlayer" fable status --json)"`, checks: 'fable status --json: applied matches the saved request (never switched here)' },
    }),
    launchJob(o, 'm1', 'dashboard', {
      title: 'dashboard restarted on D1 code; burn reads proxy_usage', from: 'D1, R10 §4 B, Sol §5', after: ['m1-schema'],
      health: {
        mac: 'm1',
        // The allowed login is a site value in the plist; it is sent as the header, never printed.
        script: `( set +x
started=$SECONDS
burn_fail() { echo "burn failed after $((SECONDS - started))s: $1" >&2; exit 1; }
p=$(plutil -extract EnvironmentVariables.TOKENLAYER_DASHBOARD_PORT raw "$LA/com.tokenlayer.dashboard.plist" 2>/dev/null || echo 8448)
login=$(plutil -extract EnvironmentVariables.TOKENLAYER_DASHBOARD_LOGINS raw "$LA/com.tokenlayer.dashboard.plist" 2>/dev/null | cut -d, -f1 | tr -d " ") || burn_fail "missing login"
[[ -n $login ]] || burn_fail "missing login"
reason="no response"
burn_ok() {
  local reply code n
  # Retry only connection failures, timeouts, dropped replies and startup 5xx.
  reply=$(curl -s -m "$(($1 < 15 ? $1 : 15))" -w '%{http_code}' -H "Tailscale-User-Login: $login" "http://127.0.0.1:$p/api/burn") || {
    case $? in
      7) reason="connection refused" ;;
      28) reason="timeout" ;;
      18|52|55|56) reason="connection dropped" ;;
      *) burn_fail "curl error $?" ;;
    esac
    return 1
  }
  code=\${reply: -3}
  # A 4xx or empty result already proves the server is listening. Fail the contract now.
  case $code in
    200) ;;
    5??) reason="HTTP $code"; return 1 ;;
    *) burn_fail "HTTP $code" ;;
  esac
  n=$(/opt/homebrew/bin/bun -e 'const r = JSON.parse(await Bun.stdin.text()); const rows = Array.isArray(r) ? r : r.rows; if (!Array.isArray(rows)) process.exit(1); console.log(rows.length)' <<<"\${reply%???}" 2>/dev/null) || burn_fail "invalid response"
  (( n > 0 )) || burn_fail "zero rows"
  echo "burn rows $n"
}
within 60 -every 2 burn_ok || burn_fail "$reason"
)`,
        checks: '/api/burn answers 200 with rows',
      },
    }),
    launchJob(o, 'm1', 'hubupdate', { title: 'hubupdate on the pinned release (no run at load)', from: 'R10 §4 B', after: ['m1-pin'] }, 'interval'),
    launchJob(o, 'm1', 'agy-quota', { title: 'agy quota collector on the pinned release', from: 'docs/agy-quota.md', after: ['m1-pin'] }, 'interval'),
    {
      id: 'm1-forecast-retired', mac: 'm1', title: 'retire the weekly forecast check', from: 'docs/forecast.md', after: ['m1-pin'],
      done: retired, markerValid: retired, verify: retired, checks: 'no forecast plist or loaded service',
      apply: [
        'jobs=$(launchctl list)',
        `if ${listed} || launchctl print "$D/${forecast}" >/dev/null 2>&1; then
  wait_idle_for ${forecast} quiet 60 || exit 1
  launchctl bootout "$D/${forecast}"
fi`,
        `${unloaded} || exit 1`,
        `if [[ -e "$LA/${forecast}.plist" ]]; then mkdir -m 700 -p "$B"; mv "$LA/${forecast}.plist" "$B/"; fi`,
      ],
      rollback: `if [[ ! -e "$LA/${forecast}.plist" && -f "$B/${forecast}.plist" ]]; then cp -p "$B/${forecast}.plist" "$LA/"; fi; if [[ -f "$LA/${forecast}.plist" ]] && ${unloaded}; then launchctl bootstrap "$D" "$LA/${forecast}.plist"; fi`,
    },
    rollupJob(o),
    launchJob(o, 'm1', 'modelcheck', { title: 'model and account check rendered from its template if installed (keeps its outbox)', from: 'docs/pinned-installs.md', after: ['m1-pin'] }, 'optional'),
    ...(o.clickhouseWindow ? [launchJob(o, 'm1', 'clickhouse', {
      title: 'ClickHouse server on the pinned release (restarts it: approved window only)', from: 'R10 §4 B (window only)', after: ['m1-dashboard', 'm1-drain', 'm4-ship'],
      health: { mac: 'm1', script: 'within 60 ping_ok && wait_beat m1', checks: '/ping ok, then an ok m1 heartbeat within 120 s if skipped', afterRestart: '/ping to succeed, then a new ok heartbeat from m1 within 300 s' },
    })] : []),
    // ── Bundles ──
    bundle(o, 'm1', 'jev', 'src/jev/main.ts', { title: 'jev drain bundle (M1)', from: 'J2, Sol §5', after: ['m1-schema'] }),
    bundle(o, 'm4', 'jev', 'src/jev/main.ts', { title: 'jev drain bundle (M4)', from: 'J2, Sol §5', after: ['m4-pin', 'm1-schema'] }),
    {
      ...bundle(o, 'm4', 'usage', 'src/usage/main.ts', { title: 'usage bundle (U2–U4 vendors and counted use)', from: 'U2, U3, U4, Sol §5', after: ['m4-pin'] }),
      verify: '[[ -s $TL/bin/threads-m4.js ]] && { [[ $APPLIED == 0 ]] || within 90 fresh_runs com.tokenlayer.usage "$(cat "$B/com.tokenlayer.usage.runs")"; } && /opt/homebrew/bin/bun -e "import { readFileSync } from \'node:fs\'; const u = JSON.parse(readFileSync(process.env.HOME + \'/.config/tokenlayer/usage.json\', \'utf8\')); const age = (Date.now() - Date.parse(u.generated_at)) / 1000; console.log(\'usage.json age\', age); process.exit(age < 120 && !u.stale && u.vendors ? 0 : 1)"',
      checks: 'the usage and M4 titles bundles are installed, and a run after install writes fresh usage.json with vendors',
    },
    {
      id: 'm1-m4-titles', mac: 'm1', title: 'the M4 thread titles arrive on the M1 (private file, mode 600, fresh)', from: 'V8, R-253 #1', after: ['m4-usage-bundle'],
      apply: [], verify: 'within 180 m4_titles_ok', checks: 'threads-m4.json is non-empty, mode 600 and under 11 min old within 3 min of the M4 install', rollback: '',
    },
    {
      id: 'm4-usage-plist', mac: 'm4', title: 'usage plist back to its template: /opt/homebrew/bin/bun, not the vite-plus shim', from: 'R9 (after merge), R11 §4.3', after: ['m4-usage-bundle'],
      idleJob: job('usage'),
      markerValid: '[[ $(plutil -extract ProgramArguments.0 raw "$LA/com.tokenlayer.usage.plist") == /opt/homebrew/bin/bun && $(lf com.tokenlayer.usage program) == /opt/homebrew/bin/bun ]]',
      capture: 'log="$HOME/Library/Logs/tokenlayer/usage.log"; if [[ -f $log ]]; then stat -f "%i %z" "$log"; else echo "0 0"; fi',
      apply: ['mkdir -m 700 -p "$B"', 'backup "$LA/com.tokenlayer.usage.plist"', 'wait_idle com.tokenlayer.usage || exit 1', 'begin_change; "$APP/scripts/deploy/setup.sh" usage'],
      verify: `[[ $(plutil -extract ProgramArguments.0 raw "$LA/com.tokenlayer.usage.plist") == /opt/homebrew/bin/bun ]] || exit 1
within 90 ran_ok com.tokenlayer.usage
log="$HOME/Library/Logs/tokenlayer/usage.log"
if [[ -f $log ]]; then
  read -r inode offset <<<"$BEFORE"
  [[ $offset =~ ^[0-9]+$ ]] || exit 1
  # A replaced or truncated file starts at byte zero. tail -c +N counts from one.
  [[ $(stat -f %i "$log") == "$inode" && $(stat -f %z "$log") -ge $offset ]] || offset=0
  tail -c "+$((offset + 1))" "$log" | awk '/^vp:/ { bad=1 } END { exit bad }'
fi`,
      checks: 'ProgramArguments[0] is Homebrew bun; a run after the reload exits 0; no new vite-plus lines in usage.log',
      rollback: 'cp -p "$B/com.tokenlayer.usage.plist" "$LA/" && launchctl bootout "$D/com.tokenlayer.usage"; launchctl bootstrap "$D" "$LA/com.tokenlayer.usage.plist"',
    },
    // ── The ratchet-live snapshot last: both ships beat first, or the heartbeat rows read MISSING and post a false FAIL ──
    {
      id: 'm1-ratchet-live', mac: 'm1', title: 'ratchet-live snapshot of the commit, plist re-rendered (its run at load posts real state)', from: 'R1 (docs/ratchet.md), R2/R3 snapshots, H1/H2 order, Sol §5', after: ['m1-ship', 'm4-ship', 'm1-schema', 'm1-jev-bundle'],
      idleJob: job('ratchet-live'),
      // Setup already starts one posting run. Resume its checks after an interrupted wait.
      done: `${ratchetLoaded} && ${snapshot}`,
      markerValid: `${ratchetLoaded} && ${snapshot}`,
      apply: [
        'mkdir -m 700 -p "$B"',
        'rm -f "$MARK/m1-ratchet-live.loaded"',
        `if ! ${snapshot}; then`,
        'rm -rf "$TL/ratchet-live.new" && mkdir -p "$TL/ratchet-live.new"',
        'git -C "$REPO" archive "$S" | tar -x -C "$TL/ratchet-live.new"',
        'begin_change; mv "$TL/ratchet-live" "$B/ratchet-live" && mv "$TL/ratchet-live.new" "$TL/ratchet-live"',
        'fi',
        'wait_idle com.tokenlayer.ratchet-live || exit 1',
        'begin_change; "$APP/scripts/deploy/setup.sh" ratchet-live',
        'touch "$MARK/m1-ratchet-live.loaded"',
      ],
      verify: [
        snapshot,
        'within 300 ran_ok com.tokenlayer.ratchet-live',
        `{
  heartbeat() {
    local v rc
    # Leave room for the M4 probe and store read (up to 25 seconds together).
    (( SECONDS - started < 35 )) || exit 1
    v=$(cd "$TL/ratchet-live" && /opt/homebrew/bin/bun ratchet/live.ts "$1") || exit 1
    printf '%s %s\\n' "$1" "$v"
    ROW="$1" AGE="$v" /opt/homebrew/bin/bun -e '
      const raw = process.env.AGE;
      const age = raw === "skip" ? raw : JSON.parse(raw);
      if (age === null || age.value === null) process.exit(2);
      if (typeof age === "number" && age >= 0 && age <= 900) process.exit(0);
      if (process.env.ROW !== "ship_heartbeat_age_s_m4" || (age !== "skip" && age.value !== "skip")) process.exit(1);
      console.log("heartbeat age not measured on M4" + (age.unreadable ? ": " + age.unreadable : ""));
    ' || { rc=$?; [[ $rc == 2 ]] && (( SECONDS - started < 30 )) || exit 1; return 1; }
  }
  for r in ship_heartbeat_age_s_m1 ship_heartbeat_age_s_m4; do
    started=$SECONDS
    within 10 heartbeat "$r" || exit 1
  done
}`,
      ].join(' && '),
      checks: 'snapshot = the pinned tree; its run at load exits 0; measured heartbeat ages are ≤ 900 s',
      rollback: 'if [[ -d "$B/ratchet-live" ]]; then { [[ ! -e "$TL/ratchet-live" ]] || mv "$TL/ratchet-live" "$B/failed-snapshot"; } && mv "$B/ratchet-live" "$TL/ratchet-live" && launchctl kickstart -k "$D/com.tokenlayer.ratchet-live"; else echo "No snapshot backup for this retry. Use the first run’s $TL/backups/after-merge-<stamp>/ratchet-live"; fi',
    },
    // ── Drift last, per Mac ──
    {
      id: 'm1-drift-ignore', mac: 'm1', title: 'spendtable (orc script, not in this repo) listed in drift-ignore', from: 'R11 §4.2', after: ['m1-pin'],
      done: 'grep -qx com.tokenlayer.spendtable "$TL/drift-ignore"',
      apply: ['echo com.tokenlayer.spendtable >> "$TL/drift-ignore"'],
      verify: 'grep -qx com.tokenlayer.spendtable "$TL/drift-ignore"', checks: 'the label is in drift-ignore',
      rollback: 'sed -i "" "/^com.tokenlayer.spendtable$/d" ~/.config/tokenlayer/drift-ignore',
    },
    ...(['m1', 'm4'] as const).map((mac): Step => ({
      id: `${mac}-drift`, mac, title: 'setup.sh drift reads 0', from: 'R10 §4, R11 §3–4',
      after: mac === 'm1'
        ? ['m1-ship', 'm1-drain', 'm1-fable', 'm1-dashboard', 'm1-hubupdate', 'm1-agy-quota', 'm1-forecast-retired', 'm1-usage-daily', 'm1-modelcheck', 'm1-jev-bundle', 'm1-ratchet-live', 'm1-drift-ignore', 'm1-m4-titles', ...(o.clickhouseWindow ? ['m1-clickhouse'] : [])]
        : ['m4-ship', 'm4-jev-bundle', 'm4-usage-plist'],
      apply: [],
      verify: drift(mac, !o.clickhouseWindow && mac === 'm1'),
      checks: mac === 'm1' && !o.clickhouseWindow ? 'exit 0, or drift on clickhouse only (deferred to its window)' : 'exit 0',
      rollback: '',
    })),
  ];
  for (const s of steps) {
    // Keep the read-only listing stable. A retry in the same second must not inherit a prior receipt.
    if (s.apply.some(command => command.includes('begin_change; '))) {
      if (attempt) s.started = `"$MARK/${s.id}.${attempt}.started"`;
      s.apply = s.apply.map(command => command.replaceAll('begin_change; ', s.started ? `: > ${s.started}; ` : ''));
    }
    if (s.id.endsWith('-bundle')) s.verify = `(${s.markerValid}) || exit 1\n${s.verify}`;
    if (!s.rollback) continue;
    const marker = `$HOME/.config/tokenlayer/after-merge/${o.sha}/${s.id}`;
    s.rollback = `rm -f "${marker}"${s.id === 'm1-ratchet-live' ? ` "${marker}.loaded"` : ''}; ${s.rollback}`;
  }
  return steps;
}

/** Every step's dependencies run before it, on the plan's own order. Returns the problems found. */
export function orderProblems(steps: Step[]) {
  const seen = new Set<string>();
  const problems: string[] = [];
  const ids = new Set(steps.map(s => s.id));
  for (const s of steps) {
    for (const dep of s.after) {
      if (!ids.has(dep)) problems.push(`${s.id} depends on unknown ${dep}`);
      else if (!seen.has(dep)) problems.push(`${s.id} runs before ${dep}`);
    }
    if (seen.has(s.id)) problems.push(`${s.id} twice`);
    seen.add(s.id);
  }
  return problems;
}

type Log = (line: string) => void;
type RunOptions = Options & { apply: boolean; exec: Exec; log?: Log; self: string };
type Outcome = { ok: boolean; changed: Step[]; failed?: Step; before: Record<string, string> };

const indent = (text: string, pad = '      ') => text.split('\n').map(l => pad + l).join('\n');
/** A rollback line the operator can paste on that Mac: the run's own values in place of the script variables. */
const paste = (text: string, o: Options, before = '') =>
  text.replaceAll('$BEFORE', before || '<none>').replaceAll('$B/', `$HOME/.config/tokenlayer/backups/after-merge-${o.stamp}/`)
    .replaceAll('$LA/', '$HOME/Library/LaunchAgents/').replaceAll('$TL/', '$HOME/.config/tokenlayer/').replaceAll('"$CH"', `"$HOME/${o.clickhouse}"`)
    .replaceAll('$D/', 'gui/$(id -u)/').replaceAll('"$D"', 'gui/$(id -u)');

/** Run (or, by default, only describe) the plan. Stops at the first failure and prints the rollback for what changed. */
export async function run(o: RunOptions): Promise<Outcome> {
  assertOptions(o);
  const log = o.log ?? console.log;
  const attempt = o.apply ? crypto.randomUUID() : '';
  const steps = buildPlan(o, attempt);
  const problems = orderProblems(steps);
  if (problems.length) throw Error(`plan out of order: ${problems.join('; ')}`);
  const script = (mac: Mac, body: string, before = '', applied = false) =>
    `${prelude(mac, o)}\nSELF=${mac === 'm1' ? quote(o.self) : '$REPO'}; BEFORE=${quote(before)}; APPLIED=${applied ? 1 : 0}\n${body}`;
  const changed: Step[] = [];
  const unmeasured: string[] = [];
  const before: Record<string, string> = {};
  let failed: Step | undefined;
  let releaseLock: string | undefined;

  log(`${o.apply ? 'APPLY' : 'DRY RUN (read-only: nothing below is changed)'} for ${o.sha}, ${steps.length} steps`);
  // The M1 heavy-job lock covers pins, bundle builds and restarts on the M1 (orc's rule); the M4 needs none.
  const reservation = o.apply ? '' : 'cat ~/.m1-heavy.next 2>/dev/null; ';
  const lock = await o.exec('m1', reservation + '[[ -d ~/.m1-heavy.lock ]] && echo held || echo free; df -g / | awk \'NR==2{print "df " $4}\'', 'probe', 'lock');
  let lockStatus = lock.out.replace(/\n/g, ', ');
  if (o.apply) {
    // A watchdog kill must never leave files in heavy-run's non-recursively removed slot.
    const markerCommand = (action: 'take' | 'release') => `python3 -IB - "$GOLEMS_HEAVY_SUITE_HELD" ~/.golems/current/scripts/hooks ~/.m1-heavy.lock/owner ~/.m1-heavy.tokenlayer-install.run ${action} 2>/dev/null <<'PYTHON'
import fcntl, os, sys
_, pid, hooks, owner_path, marker, action = sys.argv
sys.path.insert(0, hooks)
from proc_identity import start_token
birth = start_token(int(pid))
if not birth:
    sys.exit(1)
identity = f"pid={pid}\\npid_start={birth}\\n"
with open(owner_path) as owner:
    lines = owner.read().splitlines()
for key, value in (("lane", "tokenlayer-install"), ("pid", pid), ("pid_start", birth)):
    if [line for line in lines if line.startswith(key + "=")] != [key + "=" + value]:
        sys.exit(1)

# Serialize stale replacement and release. A waiter may have opened an inode
# that the previous holder unlinked before unlocking it, so recheck the path.
flags = os.O_RDWR | os.O_NOFOLLOW | (os.O_CREAT if action == "take" else 0)
while True:
    with os.fdopen(os.open(marker, flags, 0o600), "r+b") as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        if not os.path.exists(marker) or not os.path.samefile(stream.fileno(), marker):
            continue
        ours = stream.read() == identity.encode()
        if action == "release":
            if ours:
                os.unlink(marker)
        elif ours:
            sys.exit(4)
        else:
            stream.seek(0)
            stream.write(identity.encode())
            stream.truncate()
        break
PYTHON`;
    const releaseMarker = markerCommand('release');
    const releaseSlot = `echo "${LANE} released $(date +%H:%M)" >> ~/.m1-heavy.log; rmdir ~/.m1-heavy.lock`;
    const take = await o.exec('m1', `held=$GOLEMS_HEAVY_SUITE_HELD
is_ancestor() {
  local current=$$
  while (( current > 1 )); do
    current=$(ps -o ppid= -p "$current") || return 1
    [[ $current =~ ^[[:space:]]*([1-9][0-9]*)[[:space:]]*$ ]] || return 1
    current=\${BASH_REMATCH[1]}
    if [[ $current == "$held" ]]; then return 0; fi
  done
  return 1
}
take_marker() {
  ${markerCommand('take')}
}
adopted=0
if [[ $held =~ ^[1-9][0-9]*$ && -d ~/.m1-heavy.lock && -f ~/.m1-heavy.lock/owner ]] &&
   kill -0 "$held" 2>/dev/null && is_ancestor && take_marker; then
  adopted=1
  echo adopted
else
  if [[ $? == 4 ]]; then echo "another install already runs in this slot"; exit 4; fi
  next=$(cat ~/.m1-heavy.next 2>/dev/null || true)
  if [[ -n $next && $next != *${LANE}* ]]; then echo "reserved for: $next"; exit 3; fi
  mkdir ~/.m1-heavy.lock 2>/dev/null || { echo "held by another lane"; exit 4; }
  echo "${LANE} took $(date +%H:%M)" >> ~/.m1-heavy.log
fi
free=$(df -g / | awk 'NR==2{print $4}')
(( free >= 26 )) || {
  if (( adopted )); then
    ${releaseMarker}
  else
    ${releaseSlot}
  fi
  echo "df -g / reads $free, under 26"; exit 5
}
if (( ! adopted )) && [[ -n $next ]]; then : > ~/.m1-heavy.next || true; fi`, 'apply', 'lock');
    const adopted = /^adopted(?:\n|$)/.test(take.out);
    if (adopted) lockStatus = 'adopted from heavy-run (lane tokenlayer-install)';
    if (take.code !== 0) {
      log(`M1 heavy lock: ${lockStatus}`);
      log(`STOP: cannot take the M1 heavy lock (${take.out.replace(/^adopted\n/, '')}). Nothing changed.`);
      return { ok: false, changed, before };
    }
    releaseLock = adopted ? releaseMarker : releaseSlot;
  }
  log(`M1 heavy lock: ${lockStatus}`);
  try {
    for (const [i, s] of steps.entries()) {
      log(`\n[${i + 1}/${steps.length}] ${s.mac} ${s.id}: ${s.title}\n      from: ${s.from}`);
      const marker = `[[ -f "$MARK/${s.id}" ]]` + (s.markerValid ? ` && ${s.markerValid}` : '');
      const isDone = await o.exec(s.mac, script(s.mac, s.done ? `${marker} || { ${s.done}; }` : marker), 'probe', s.id);
      const already = isDone.code === 0;
      if (s.capture) {
        const c = await o.exec(s.mac, script(s.mac, s.capture), 'probe', s.id);
        before[s.id] = c.code === 0 ? c.out.trim() : '';
        log(`      now: ${before[s.id] || '(nothing)'}`);
      }
      if (!o.apply) {
        if (isDone.code === 255) log('      state: UNREACHABLE (ssh exit 255): an apply run would stop here');
        else if (isDone.code === 3) log('      state: known only once an earlier step has run: an apply run decides then');
        else log(`      state: ${already ? 'already in place: apply would be skipped' : s.apply.length ? 'would apply' : 'check only'}`);
        if (s.apply.length) log(`      commands:\n${indent(s.apply.join('\n'), '        $ ')}`);
        log(`      check: ${s.checks}${s.health ? `; ${s.health.mac}: ${(!already && s.health.afterRestart) || s.health.checks}` : ''}`);
        if (s.rollback) log(`      rollback: ${paste(s.rollback, o, before[s.id])}`);
        if (!s.apply.length) {
          const v = await o.exec(s.mac, script(s.mac, s.verify), 'probe', s.id);
          log(`      check now: ${v.code === 0 ? 'PASS' : `FAIL (exit ${v.code}): an apply run would stop here`}${v.out ? `\n${indent(v.out)}` : ''}`);
        }
        continue;
      }
      const applied = !already && s.apply.length > 0;
      if (applied) {
        const commands: string[] = [];
        if (s.idleJob) {
          const idle = await o.exec(s.mac, script(s.mac, `wait_idle ${s.idleJob} probe`), 'probe', s.id);
          if (idle.code !== 0) { failed = s; log(indent(idle.out)); break; }
          const waited = idle.out.trim() || '0';
          if (!/^\d{1,3}$/.test(waited)) { failed = s; log('      invalid idle wait'); break; }
          commands.push(`idle_waited=${waited}; wait_idle ${s.idleJob} quiet || exit 75`);
        }
        commands.push('mkdir -m 700 -p "$MARK"', `rm -f "$MARK/${s.id}"`, ...s.apply);
        const a = await o.exec(s.mac, script(s.mac, commands.join('\n'), before[s.id]), 'apply', s.id);
        if (a.code !== 0 && s.started) {
          const receipt = await o.exec(s.mac, script(s.mac, `[[ ! -d "$MARK" || -x "$MARK" ]] || exit 2
[[ -f ${s.started} ]] || exit 3`), 'probe', s.id);
          if (receipt.code !== 3) {
            log(`      ${s.id} may have changed. Check the job before using its rollback.`);
            changed.push(s);
          }
        } else changed.push(s);
        if (a.out) log(indent(a.out));
        if (a.code !== 0) { failed = s; log(`      FAILED (exit ${a.code})`); break; }
      } else if (already) log('      already in place: skipped');
      const v = await o.exec(s.mac, script(s.mac, s.verify, before[s.id], applied), 'verify', s.id);
      if (v.out) log(indent(v.out));
      if (v.code !== 0) { failed = s; log(`      CHECK FAILED (exit ${v.code}): ${s.checks}`); break; }
      if (s.health) {
        const waiting = applied && s.health.afterRestart;
        if (waiting) log(`      waiting for ${waiting}`);
        const h = await o.exec(s.health.mac, script(s.health.mac, s.health.script, before[s.id], applied), 'verify', s.id);
        if (h.out) log(indent(h.out));
        if (h.code !== 0) { failed = s; log(`      CHECK FAILED on ${s.health.mac} (exit ${h.code}): ${waiting || s.health.checks}`); break; }
      }
      if (s.apply.length && (!already || s.done)) {
        const path = `"$MARK/${s.id}"`;
        let save = `{ [[ -f ${path} ]] || touch ${path}; }`;
        if (s.id === 'm1-ratchet-live') {
          // Refresh the receipt even when the posting job did not need another reload.
          for (const row of v.out.split('\n')) if (row.startsWith('heartbeat age not measured on M4')) unmeasured.push(row);
          save = `printf '%s\\n' ${quote(v.out)} > ${path}`;
        }
        const saved = await o.exec(s.mac, script(s.mac, `mkdir -m 700 -p "$MARK" && ${save}`), 'apply', s.id);
        if (saved.code !== 0) { failed = s; log('      FAILED to save marker'); break; }
      }
      log(`      ok: ${s.checks}`);
    }
    // deploy replaces the XML by rename before reloading. Check the actual file even if its shell died.
    const config = changed.find(s => s.id === 'm1-clickhouse-config');
    if (failed && config) {
      const state = await o.exec('m1', script('m1', `old="$B/config-${attempt}/clickhouse.xml"
[[ -f "$old" ]] || exit 3
if cmp -s "$old" "$TL/clickhouse.xml"; then exit 4; else [[ $? == 1 ]] || exit 5; fi`), 'probe', config.id);
      if (state.code === 4) changed.splice(changed.indexOf(config), 1);
      else if (state.code === 5) log('      clickhouse.xml may have changed. Compare it with the backup before restoring.');
      else if (state.code !== 0) {
        config.rollback = '';
        log('      clickhouse.xml may have changed. No verified backup for this run. Check it before reloading.');
      }
    }
  } finally {
    if (releaseLock) await o.exec('m1', releaseLock, 'apply', 'lock');
  }
  if (failed) {
    log(`\nSTOPPED at ${failed.mac} ${failed.id}. Nothing after it ran. Rollback for what this run changed, newest first:`);
    if (!changed.length) log('  (nothing was changed)');
    for (const s of [...changed].reverse()) if (s.rollback) log(`  ${s.mac} ${s.id}: ${paste(s.rollback, o, before[s.id])}`);
    log('Steps already in place before this run were not changed and need no rollback. Fix the cause and rerun: finished steps are skipped.');
  } else if (o.apply) log(unmeasured.length ? `\nDONE: installed with ${unmeasured.join(', ')}.` : '\nDONE: every step is in place and checked.');
  log(`\nNot part of this run: R12's repartition (own window, receipts/R12.md §5)${o.clickhouseWindow ? '' : '; the ClickHouse job repoint (approved window, --clickhouse-window)'}; dropping credentials_snap and R7's scratch tables (Etan); the bundle-usage-bytes tighten-back PR.`);
  return { ok: !failed, changed, failed, before };
}

/** POSIX single quotes for one ssh argument. */
export const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
export const realExec: Exec = async (mac, script) => {
  // Do not let caller debug options or startup files run before the script's first tracing guard.
  // The remote environment is independent of ours, so scrub it at the remote bash boundary too.
  const env = { ...process.env };
  for (const key of ['SHELLOPTS', 'BASHOPTS', 'BASH_ENV', 'ENV']) delete env[key];
  const guarded = `set +x\nset +v\nunset BASH_ENV ENV; export -n SHELLOPTS BASHOPTS\n${script}`;
  const argv = mac === 'm1' ? ['bash', '-c', guarded] : ['ssh', '-n', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', 'macbook-pro', `env -u SHELLOPTS -u BASHOPTS -u BASH_ENV -u ENV bash -c ${quote(guarded)}`];
  const p = Bun.spawn(argv, { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out: `${out}${err}`.trim() };
};

/** The ClickHouse binary path under $HOME, from setup.sh's CH= line (the one place its version lives). */
export function clickhouseFromSetup(repo: string) {
  const m = /^\s*CH="\$HOME\/([^"]+)"$/m.exec(readFileSync(join(repo, 'scripts/deploy/setup.sh'), 'utf8'));
  if (!m) throw Error('scripts/deploy/setup.sh has no CH= line');
  return m[1];
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const known = ['--commit', '--apply', '--clickhouse-window'];
  const input = args[args.indexOf('--commit') + 1];
  const usage = 'usage: bun scripts/after-merge-install.ts --commit <full or short hex sha on origin/main> [--apply] [--clickhouse-window]';
  if (!args.includes('--commit') || !input || args.some((a, i) => a.startsWith('--') && !known.includes(a)) || args.filter(a => !a.startsWith('--')).length !== 1) {
    console.error(usage);
    process.exit(2);
  }
  const self = resolve(import.meta.dir, '..');
  // Validated and resolved here, before any script is built or run (the dry run included): it goes into bash on both Macs.
  let sha: string;
  try { sha = resolveCommit(self, input); } catch (err) { console.error(`${(err as Error).message}\n${usage}`); process.exit(2); }
  // Step 3 can update the checkout, but Bun has already loaded this installer.
  const script = 'scripts/after-merge-install.ts';
  const target = spawnSync('git', ['-C', self, 'rev-parse', `${sha}:${script}`]);
  const running = spawnSync('git', ['-C', self, 'hash-object', '--path', script, import.meta.path]);
  if (target.status !== 0 || running.status !== 0 || !running.stdout.equals(target.stdout)) {
    console.error(`Installer does not match the target. Run git -C ~/Gits/tokenlayer merge --ff-only ${sha} first; to roll back to an older commit, stop com.tokenlayer.usage-daily first (docs/pinned-installs.md, "Roll back"), then use scripts/deploy/setup.sh use ${sha}.`);
    process.exit(2);
  }
  const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, '');
  const outcome = await run({ sha, stamp, apply: args.includes('--apply'), clickhouseWindow: args.includes('--clickhouse-window'), clickhouse: clickhouseFromSetup(self), exec: realExec, self });
  process.exit(outcome.ok ? 0 : 1);
}
