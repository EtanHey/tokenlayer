import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plan, prelude, quote, run } from '../../scripts/after-merge-install';
import { repoint } from '../../scripts/deploy/pin';
import { repoFunctionsSQL } from '../../src/lib/repo';
import { FOLDERS_READY_SQL } from '../../src/lib/session-folders';

const options = { sha: 'a'.repeat(40), stamp: new Date().toISOString().replace(/[-:]|\.\d+/g, ''), clickhouse: 'unused' };
const step = (id: string) => plan(options).find(s => s.id === id)!;

// Run the actual step shell in a disposable home. Advance a virtual clock on each sleep.
function check(id: string, setup: string, body = step(id).verify) {
  const home = mkdtempSync(join(tmpdir(), 'installer-'));
  try {
    // Send Bun commands through the fixture function on Linux too. Leave the usage plist value intact.
    const commands = body.replace(/\/opt\/homebrew\/bin\/bun(?= -e | "\$APP\/)/g, 'bun');
    const script = `${prelude(step(id).mac, options)}
      elapsed=0; BEFORE=41; APPLIED=1
      sleep() { elapsed=$((elapsed + $1)); (( elapsed <= 90 )) || exit 99; }
      launchctl() { exit 98; }
      chq() { exit 97; }
      bun() { ${quote(process.execPath)} "$@"; }
      mkdir -p "$LA" "$APP/scripts/deploy" "$HOME/Library/Logs/tokenlayer"
      ${setup}
      ${commands}`;
    const r = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8', env: { HOME: home } });
    expect(r.stderr).toBe('');
    return r.status;
  } finally { rmSync(home, { recursive: true, force: true }); }
}

test('schema applies and checks both first-ingest objects before the lag reader, leaving them on rollback', () => {
  const schema = step('m1-schema');
  expect(schema.apply.at(-1)).toContain('010a_session_first_ingest');
  for (const name of ['session_first_ingest', 'mv_session_first_ingest'])
    expect(schema.verify).toContain(`EXISTS TABLE tokenlayer.${name}`);
  expect(step('m1-ratchet-live').after).toContain(schema.id);
  expect(schema.rollback).toContain('010a');
  // The one thing to drop: 016's view, if it makes the shippers' inserts fail. It holds no rows.
  const off = 'DROP VIEW tokenlayer.mv_session_folder_days';
  expect(schema.rollback).toContain(off);
  expect(schema.rollback.replace(off, '')).not.toMatch(/\bDROP\s+(TABLE|VIEW)/i);
  // The dashboard reads 016's table, so it is created and filled first.
  expect(schema.apply.some(line => line.includes('"$APP/src/lib/session-folders.ts"'))).toBe(true);
  const ids = plan(options).map(s => s.id);
  expect(ids.indexOf('m1-dashboard')).toBeGreaterThan(ids.indexOf('m1-schema'));
  // The installer writes this query out, because it runs without the repo; it must stay the one the dashboard reads.
  expect(schema.verify).toContain(`$(chq "SELECT ${FOLDERS_READY_SQL}") == 1`);
});

test('schema retry replaces a partial view read with the complete definition', () => {
  const save = step('m1-schema').apply.find(line => line.includes('save_view'))!;
  expect(check('m1-schema', '', `
    set +e
    (
      set -e
      chq() { echo 'CREATE VIEW'; return 7; }
      ${save}
    )
    failed=$?
    set -e
    [[ $failed != 0 ]]
    chq() { echo 'CREATE VIEW synthetic AS SELECT 1'; }
    ${save}
    [[ $(cat "$MARK/006.sql") == 'CREATE VIEW synthetic AS SELECT 1' ]]`)).toBe(0);
});

test('schema retry restores the first views after a stop before the mark', () => {
  const schema = step('m1-schema');
  const save = schema.apply.slice(0, schema.apply.findIndex(line => line.includes('repoFunctionsSQL'))).join('\n');
  expect(check(schema.id, `
    mkdir -p "$MARK"; touch "$MARK/006.sql"; echo CLICKHOUSE_USER=synthetic > "$TL/clickhouse.env"
    chq() { echo "CREATE VIEW $1 AS SELECT $version"; }
    CH=fake; fake() { cat >> "$HOME/restored"; }`, `
    version=1
    ${save}
    version=2; B=$B-retry
    ${save}
    ${schema.rollback}
    [[ $(grep -c 'AS SELECT 1' "$HOME/restored") == 2 ]]`)).toBe(0);
});

test('schema recreates the repo rule from the pinned tree before the view that copies it', () => {
  const { apply } = step('m1-schema');
  const functions = apply.findIndex(line => line.includes('repoFunctionsSQL'));
  expect(functions).toBeGreaterThan(-1);
  expect(functions).toBeLessThan(apply.findIndex(line => line.includes('006_session_context')));
  // Run the real lines: the SQL comes from $APP (a link to this checkout) and a stand-in client keeps what it is given.
  const status = check('m1-schema', `
    mkdir -p "$TL/app" "$HOME/bin"; rmdir "$APP/scripts/deploy" "$APP/scripts" "$APP"; ln -s ${quote(process.cwd())} "$APP"
    printf 'CLICKHOUSE_USER=synthetic\\n' > "$TL/clickhouse.env"
    chq() { echo 'CREATE VIEW synthetic AS SELECT 1'; }
    CH=fake_client; fake_client() { for file do :; done; case $file in *.sql) echo "== $(basename "$file")"; cat "$file" ;; esac >> "$HOME/sent"; }`,
    // Not the fill of 016: it talks to the server itself, and here that could be this Mac's own (session-folders.it.test.ts).
    `${apply.filter(line => !line.includes('session-folders.ts')).join('\n')}
    [[ $(grep -c '^CREATE OR REPLACE FUNCTION tokenlayer_repo_v2 ' "$HOME/sent") == 1 ]] || exit 11
    ! grep -Eq 'FUNCTION tokenlayer_repo( |$)' "$HOME/sent" || exit 12
    [[ $(grep -n 'FUNCTION tokenlayer_repo_v2' "$HOME/sent" | cut -d: -f1) -lt $(grep -n '^== 006' "$HOME/sent" | cut -d: -f1) ]] || exit 13`);
  expect(status).toBe(0);
});

test('schema check refuses a live rule or view that still files newer T3 worktrees under Gits', () => {
  const verify = (repo: string, view: string, filled = 1) => check('m1-schema', `
    chq() { case $1 in
      *session_folder_days*) echo ${filled} ;;
      *tokenlayer_repo_v2*) echo ${quote(repo)} ;;
      *v_provider_usage_compare\\ FORMAT*) echo 'raw_has_created_at 7d-utilization typesafe' ;;
      *v_session_events_context\\ FORMAT*) echo ${quote(view)} ;;
      *EXISTS*) echo 1 ;;
    esac; }`);
  const newer = readFileSync('schema/006_session_context.sql', 'utf8') + repoFunctionsSQL().join('\n');
  expect(verify('repo-a repo-b (other)', newer)).toBe(0);
  expect(verify('repo-a repo-b (other)', newer, 0)).toBe(1); // 016's table is there but not filled
  expect(verify('Gits repo-b Gits', newer)).toBe(1);
  // The pattern as it was before the newer layout was known.
  expect(verify('repo-a repo-b (other)', newer.replaceAll('(?:[Gg]its', '([^/]+'))).toBe(1);
});

/** Writes a stand-in launchctl to $1. It knows the rollup job (`$HOME/loaded`, `$HOME/disabled`); each command in `broken` fails and does nothing. */
const launchd = (broken: string[] = []) => `cat > "$1" <<'CTL'
#!/bin/bash
echo "$1" >> "$HOME/calls"
label=com.tokenlayer.usage-daily
[[ ' ${broken.join(' ')} ' != *" $1 "* ]] || exit 1
case $1 in
  list) printf 'PID\\tStatus\\tLabel\\n'; [[ ! -e $HOME/loaded ]] || printf -- '-\\t0\\t%s\\n' $label; exit 0 ;;
  print-disabled)
    printf '\\tdisabled services = {\\n\\t\\t"com.tokenlayer.drain" => enabled\\n'
    [[ ! -e $HOME/disabled ]] || printf '\\t\\t"%s" => disabled\\n' $label
    [[ ! -e $HOME/enabled ]] || printf '\\t\\t"%s" => enabled\\n' $label
    printf '\\t}\\n'; exit 0 ;;
esac
[[ $* == *$label* ]] || exit 0
case $1 in
  disable) rm -f "$HOME/enabled"; touch "$HOME/disabled" ;;
  enable) rm -f "$HOME/disabled"; touch "$HOME/enabled" ;;
  print) [[ -e $HOME/loaded ]] || exit 113; printf '\\tprogram = %s/bin/job\\n' "$HOME/.config/tokenlayer/app/current" ;;
  bootout) [[ -e $HOME/loaded ]] || exit 3; rm "$HOME/loaded" ;;
  bootstrap) [[ ! -e $HOME/disabled ]] || exit 5; touch "$HOME/loaded" ;;
esac
CTL
chmod +x "$1"`;

/**
 * Run the M1 rollback lines a stopped install really prints, newest first, against a stand-in launchd whose rollup job is
 * loaded. `$HOME/bad` records every moment that job is loaded while an older release is pinned.
 */
async function printedRollback(failAt: string, broken: string[] = []) {
  const lines: string[] = [], old = 'b'.repeat(40);
  await run({
    ...options, self: '/repo', apply: true, log: l => lines.push(l),
    exec: async (_mac, script, kind, id) => {
      const done = script.includes('$MARK/');
      if (kind === 'probe') return { code: done ? 1 : 0, out: id === 'm1-pin' && !done ? old : '' };
      return { code: kind === 'verify' && id === failAt ? 1 : 0, out: '' };
    },
  });
  const all = lines.join('\n'), text = all.slice(all.indexOf('STOPPED at')).split('\n');
  const own = text.flatMap(l => /^ {2}m1 m1-(?:usage-daily|pin): (.*)$/.exec(l)?.[1] ?? []);
  const home = mkdtempSync(join(tmpdir(), 'rollback-'));
  try {
    const r = spawnSync('/bin/bash', ['-c', `
      mkdir -p "$HOME/bin" "$HOME/Library/LaunchAgents" "$HOME/Gits/tokenlayer/scripts/deploy" "$HOME/.config/tokenlayer/backups/after-merge-${options.stamp}"
      echo '<plist/>' | tee "$HOME/.config/tokenlayer/backups/after-merge-${options.stamp}/com.tokenlayer.usage-daily.plist" > "$HOME/Library/LaunchAgents/com.tokenlayer.usage-daily.plist"
      touch "$HOME/loaded"; echo ${options.sha} > "$HOME/current"
      set -- "$HOME/bin/launchctl"
      ${launchd(broken)}
      cat > "$HOME/Gits/tokenlayer/scripts/deploy/setup.sh" <<'SETUP'
#!/bin/bash
[[ $1 == use && $# == 2 ]] || exit 2
echo "$2" > "$HOME/current"
SETUP
      chmod +x "$HOME/Gits/tokenlayer/scripts/deploy/setup.sh"
      export PATH="$HOME/bin:$PATH"
      see() { if [[ -e $HOME/loaded && $(cat "$HOME/current") == ${old} ]]; then echo "$1" >> "$HOME/bad"; fi; }
      ${own.map(l => `{ ${l}\n}\nsee step`).join('\n')}
      # The next login loads every plist in LaunchAgents that is not disabled.
      [[ -e $HOME/disabled || ! -e $HOME/Library/LaunchAgents/com.tokenlayer.usage-daily.plist ]] || touch "$HOME/loaded"
      see login
      echo "== $(cat "$HOME/current") $(tr '\\n' ' ' < "$HOME/bad" 2>/dev/null)"`],
    { encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin' } });
    const [said, state] = r.stdout.split('== ');
    return { lines: own, said, current: state.split(' ')[0], bad: state.trim().split(' ').slice(1), old };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

for (const failAt of ['m1-schema', 'm1-usage-daily', 'm1-modelcheck'])
  test(`the rollback printed after ${failAt} fails never leaves an older release's rollup running, not even after a login`, async () => {
    const r = await printedRollback(failAt);
    expect(r.lines).toHaveLength(failAt === 'm1-schema' ? 1 : 2);
    expect(r.current).toBe(r.old);
    expect(r.bad).toEqual([]);
    expect(r.said).toContain('Keep com.tokenlayer.usage-daily stopped');
    expect(r.said).toContain('launchctl enable');
  });

// Going back needs both facts, each from a command that worked: the job is disabled, and it is gone.
for (const broken of [['disable'], ['bootout'], ['list'], ['print-disabled'], ['bootout', 'print']])
  test(`the printed rollback does not go back when launchctl ${broken.join(' and ')} fails`, async () => {
    const r = await printedRollback('m1-schema', broken);
    expect(r.current).toBe(options.sha);
    expect(r.bad).toEqual([]);
    expect(r.said).toContain('the pin was left alone');
  });

test('no other rollback flips the pin or starts the rollup job', () => {
  for (const s of plan({ ...options, clickhouseWindow: true })) {
    if (s.id !== 'm1-pin' && s.id !== 'm4-pin') expect(s.rollback).not.toMatch(/setup\.sh (use|pin)/);
    expect(s.rollback).not.toMatch(/launchctl (bootstrap|kickstart)[^;&]*usage-daily/);
  }
});

describe('the next install and a rollup job that a rollback stopped, even if this commit was installed before', () => {
  const job = step('m1-usage-daily');
  const fake = (state: string, broken: string[] = []) => `
    set -- "$HOME/launchctl"
    ${launchd(broken)}
    launchctl() { "$HOME/launchctl" "$@"; }
    drift_ok() { true; }; drift_state() { echo ok; }; bun() { echo reload >> "$HOME/calls"; launchctl bootstrap "$D" com.tokenlayer.usage-daily; }
    touch "$LA/com.tokenlayer.usage-daily.plist" ${state}`;
  const loaded = '"$HOME/loaded"', disabled = '"$HOME/disabled"';
  const skipped = (state: string, broken?: string[]) => check(job.id, fake(state, broken), `(${job.markerValid})`) === 0;
  const passes = (state: string, broken?: string[]) => check(job.id, fake(state, broken)) === 0;

  test('a stopped job is enabled, started and then passes', () => {
    expect(skipped(disabled)).toBe(false);
    expect(check(job.id, fake(disabled), `${job.apply.join('\n')}
      [[ $(grep -Ev 'print|bootstrap' "$HOME/calls" | tr '\\n' ' ') == "enable reload " ]] || exit 95
      ${job.verify}`)).toBe(0);
  });
  test('a loaded, enabled job is skipped and passes', () => {
    for (const state of [loaded, `${loaded} "$HOME/enabled"`]) {
      expect(skipped(state)).toBe(true);
      expect(passes(state)).toBe(true);
    }
  });
  test('a job that is loaded but disabled is not skipped', () => expect(skipped(`${loaded} ${disabled}`)).toBe(false));
  test('a job that is loaded but disabled does not pass', () => expect(passes(`${loaded} ${disabled}`)).toBe(false));
  test('without the disabled list the step is neither skipped nor passed', () => {
    expect(skipped(loaded, ['print-disabled'])).toBe(false);
    expect(passes(loaded, ['print-disabled'])).toBe(false);
  });
});

function restartDrain(exitAt: number, replacement = '', stale = false) {
  const job = step('m1-drain');
  return check(job.id, `
    ${exitAt > 30 ? `trap '[[ $(cat "$HOME/time") == 30000 && $(cat "$HOME/actions") == term ]] || exit 96' EXIT` : ''}
    echo "<string>$${stale ? 'REPO' : 'CUR'}/src/drain/main.ts</string>" > "$LA/com.tokenlayer.drain.plist"
    ln -s "$PWD/scripts/deploy/jobs.ts" "$APP/scripts/deploy/jobs.ts"
    echo 0 > "$HOME/time"
    cat > "$HOME/clock.ts" <<'CLOCK'
let t = 0;
Date.now = () => t;
Bun.sleep = async ms => { t += ms; require('fs').writeFileSync(import.meta.dir + '/time', String(t)); };
CLOCK
    cat > "$HOME/launchctl" <<'CTL'
#!/bin/bash
elapsed=$(( $(cat "$HOME/time") / 1000 ))
case "$1" in
  kill) [[ $2 == SIGTERM ]] || exit 98; echo term >> "$HOME/actions" ;;
  print)
    [[ ! -f $HOME/unloaded ]] || exit 113
    if (( elapsed < ${exitAt} )); then printf '\\tpid = 41\\n'
    elif [[ -n '${replacement}' ]]; then printf '\\tpid = ${replacement}\\n'; fi ;;
  kickstart) [[ $2 != -k ]] || exit 98; echo "start $elapsed" >> "$HOME/actions" ;;
  bootout) touch "$HOME/unloaded" ;;
  bootstrap) echo "reload $elapsed" >> "$HOME/actions" ;;
  *) exit 98 ;;
esac
CTL
    printf '#!/bin/bash\\nexit 0\\n' > "$HOME/plutil"
    chmod +x "$HOME/launchctl" "$HOME/plutil"
    export PATH="$HOME:/usr/bin:/bin"
    bun() { ${quote(process.execPath)} --preload "$HOME/clock.ts" "$@" 2>&1; }
  `, job.apply.join('\n') + `
    [[ $(cat "$HOME/actions") == "term
${stale ? 'reload' : 'start'} ${exitAt}" ]]`);
}

test('drain waits for SIGTERM exit before a non-killing start or plist reload', () => {
  expect(restartDrain(10)).toBe(0);
  expect(restartDrain(30)).toBe(0);
  expect(restartDrain(5, '42')).toBe(0);
  expect(restartDrain(10, '', true)).toBe(0);
}, 15000);

test('drain stops the install after 30 seconds instead of killing a slow pass', () => {
  expect(restartDrain(35)).toBe(1);
});

// Top-level fields only. The nested coalition state must never count as the service state.
function drain(sample: string, applied = 1) {
  return check('m1-drain', `
    APPLIED=${applied}
    echo "<string>$CUR/src/drain/main.ts</string>" > "$LA/com.tokenlayer.drain.plist"
    launchctl() {
      local state=running runs=1 pid=42 result="last exit code = 0"
      ${sample}
      cat <<PRINT
gui/501/com.tokenlayer.drain = {
	state = $state
	program = $CUR/bin/tokenlayer usage recorder
	runs = $runs
	pid = $pid
	$result
	resource coalition = {
		state = running
	}
}
PRINT
    }`);
}

// Reconstruct the reported xpcproxy case with synthetic IDs. Only the first print has a PID.
const spawning = `
  state=waiting
  if (( elapsed > 0 )); then pid=; fi
  if (( elapsed >= 45 )); then state=xpcproxy; runs=2; fi`;

test('a clean drain spawning again after 45 s passes even when every running sample was missed', () => {
  expect(drain(spawning)).toBe(0);
  expect(drain(spawning + '; pid=$((42 + elapsed))')).toBe(0);
});
test('KeepAlive rejects a stalled spawn, a failed run and an unchanged PID', () => {
  expect(drain(spawning + '; runs=1')).toBe(1);
  expect(drain(spawning + '; pid=41')).toBe(1);
  expect(drain(spawning + '; result="last exit code = (never exited)"')).toBe(1);
  expect(drain(spawning + '; result="last exit code = 1"')).toBe(1);
  for (const code of ['1', '78: EX_CONFIG'])
    expect(drain(`if (( elapsed >= 10 )); then runs=2; result="last exit code = ${code}"; fi`)).toBe(1);
  expect(drain('pid=41')).toBe(1);
});
test('a long-lived job can have no previous exit and a skipped restart can keep its PID', () => {
  expect(drain('result="last exit code = (never exited)"')).toBe(0);
  expect(drain('pid=41', 0)).toBe(0);
});
test('KeepAlive ignores a stale failure until the run count advances', () => {
  expect(drain('result="last exit code = 1"')).toBe(0);
  expect(drain('result="last exit code = 1"; if (( elapsed >= 10 )); then runs=2; fi')).toBe(1);
});
test('KeepAlive requires the first replacement PID to still be running after ten seconds', () => {
  expect(drain('runs=$((1 + elapsed / 10)); pid=$((41 + runs)); result=')).toBe(1);
});
test('KeepAlive rejects a terminating signal on a later run even without an exit code', () => {
  expect(drain(`
    runs=$((1 + elapsed / 10)); pid=$((41 + runs))
    if (( runs > 1 )); then result="last terminating signal = Abort trap: 6"; fi`)).toBe(1);
  // A later clean spawn must not hide the signal, even if launchd omitted the PID.
  expect(drain(spawning + '; if (( elapsed == 45 )); then result="last terminating signal = Abort trap: 6"; fi')).toBe(1);
});

for (const marker of [false, true]) {
  for (const state of ['other branch', 'tracked edit', 'untracked file']) {
    test(`root checkout with ${state}, marker=${marker}`, async () => {
      const home = mkdtempSync(join(tmpdir(), 'checkout-'));
      const shell = (script: string) => {
        const r = spawnSync('/bin/bash', ['-c', 'sysctl() { echo booted; }\n' + script], { encoding: 'utf8', env: { HOME: home } });
        return { code: r.status ?? 99, out: r.stdout.trim() };
      };
      try {
        const init = shell(`set -e
          mkdir -p "$HOME/Gits/tokenlayer"; cd "$HOME/Gits/tokenlayer"
          git init -q -b main
          echo original > tracked; git add tracked
          git -c user.name=test -c user.email=someone@example.com commit -qm initial
          git rev-parse HEAD`);
        expect(init.code).toBe(0);
        const opts = { ...options, sha: init.out };
        const setup = state === 'other branch' ? 'git branch -m other' :
          state === 'tracked edit' ? 'echo changed > tracked' : 'echo extra > untracked';
        const prefix = prelude('m4', opts);
        expect(shell(`${prefix}\ncd "$REPO"\n${setup}\n${marker ? 'mkdir -p "$MARK"; touch "$MARK/m4-checkout"' : ''}`).code).toBe(0);
        const writes: string[] = [];
        const result = await run({ ...opts, self: '/repo', apply: true, log: () => {},
          exec: async (mac, script, kind, id) => {
            if (kind === 'apply' && id !== 'lock') writes.push(id);
            if (mac === 'm4' && (id === 'm4-reachable' || id === 'm4-checkout') && kind !== 'apply') return shell(script);
            return { code: 0, out: '' };
          } });
        const valid = state === 'untracked file';
        expect(result.ok).toBe(valid);
        if (!valid) expect(writes).toEqual([]);
        const checkout = step('m4-checkout');
        for (const check of [checkout.done, checkout.verify])
          expect(shell(`${prefix}\n${check}`).code === 0).toBe(valid);
      } finally { rmSync(home, { recursive: true, force: true }); }
    });
  }
}

// Persist only this step's fake Mac between runs. Setup can stop after writing the plist.
function retryFixture(id: string, busyAtApply = 0) {
  const home = mkdtempSync(join(tmpdir(), 'retry-'));
  const lines: string[] = [];
  const shell = (script: string) => {
    const r = spawnSync('/bin/bash', ['-c', `
      # Make SECONDS a normal variable so the virtual clock never advances on its own.
      unset SECONDS; SECONDS=0
      launchctl() {
        if [[ $1 == print && -f $HOME/race ]]; then
          case $(cat "$HOME/phase") in
            build) printf '\\truns = 41\\n' ;;
            moving) printf '\\truns = 42\\n\\tpid = 77\\n' ;;
            finished) printf '\\truns = 42\\n' ;;
            next) printf '\\truns = 43\\n\\tlast exit code = %s\\n' "$(cat "$HOME/race")"; return ;;
          esac
          printf '\\tlast exit code = 0\\n'; return
        fi
        if [[ $1 == kickstart && $2 == -k ]]; then echo killed >> "$HOME/actions"; fi
        case $1 in
          print) printf '\\tprogram = /opt/homebrew/bin/bun\\n\\truns = %s\\n\\tlast exit code = 0\\n' "$(wc -l < "$HOME/actions")"
            if [[ -f $HOME/busy ]] && (( $(cat "$HOME/busy") > 0 )); then printf '\\tpid = 77\\n'; fi ;;
          *) echo "$1" >> "$HOME/actions" ;;
        esac
      }
      sleep() {
        if [[ -f $HOME/elapsed && -f $HOME/asked ]]; then SECONDS=$((started + $(cat "$HOME/elapsed"))); fi
        if [[ -f $HOME/race ]]; then
          if [[ $(cat "$HOME/phase") == moving ]]; then echo finished > "$HOME/phase"; else echo next > "$HOME/phase"; fi
        elif [[ -f $HOME/busy ]]; then echo $(( $(cat "$HOME/busy") - $1 )) > "$HOME/busy"
        else echo scheduled >> "$HOME/actions"; fi
      }
      plutil() { cat "$4"; }
      git() { tar -cf - -C "$APP" .; }
      bun() { case $1 in -e) if [[ -n \${ROW:-} ]]; then ${quote(process.execPath)} "$@"; fi ;; build) echo moving > "$HOME/phase"; echo built > "\${!#}" ;; ratchet/live.ts)
        echo "$2" >> "$HOME/asked"
        if [[ -f $HOME/$2 ]]; then cat "$HOME/$2"; if [[ -f $HOME/recover ]]; then rm "$HOME/$2"; fi
        elif [[ -f $HOME/late ]]; then echo 999
        elif [[ $2 == ship_heartbeat_age_s_m1 || -f $HOME/awake ]]; then echo 12.5
        else echo skip; fi ;; esac; }
      ${script.replace(/\/opt\/homebrew\/bin\/bun(?= (build|-e|ratchet\/live.ts) )/g, 'bun')}
    `], { encoding: 'utf8', env: { HOME: home } });
    return { code: r.status ?? 99, out: r.stdout.trim() };
  };
  const init = shell(`${prelude(step(id).mac, options)}
    mkdir -p "$APP/scripts/deploy" "$LA" "$TL/bin" "$TL/ratchet-live"
    echo old > "$TL/bin/jev.js"; echo old > "$TL/bin/usage.js"
    echo shim > "$LA/com.tokenlayer.usage.plist"
    echo old > "$HOME/actions"
    cat > "$APP/scripts/deploy/setup.sh" <<'SETUP'
#!/bin/bash
echo /opt/homebrew/bin/bun > "$HOME/Library/LaunchAgents/com.tokenlayer.$1.plist"
[[ ! -f $HOME/stop ]] || exit 42
echo reload >> "$HOME/actions"
SETUP
    chmod +x "$APP/scripts/deploy/setup.sh"`);
  expect(init.code).toBe(0);
  return {
    home, shell, lines,
    actions: () => readFileSync(join(home, 'actions'), 'utf8').trim().split('\n'),
    install: (stopAfter = false) => run({ ...options, self: '/repo', apply: true, log: l => lines.push(l),
      exec: async (_, script, kind, key) => {
        if (key !== id) return { code: stopAfter && key === 'm4-drift' && kind === 'verify' ? 1 : 0, out: '' };
        if (kind === 'apply' && busyAtApply) {
          writeFileSync(join(home, 'busy'), String(busyAtApply));
          busyAtApply = 0;
        }
        return shell(script);
      } }),
    close: () => rmSync(home, { recursive: true, force: true }),
  };
}

// Run the job and health scripts in independent shells. Only the M1 knows store time.
for (const id of ['m1-ship', 'm4-ship', 'm1-clickhouse']) {
  for (const scenario of ['old only', 'error then ok', 'skipped']) {
    test(`restart heartbeat: ${id}, ${scenario}`, async () => {
      const host = id === 'm4-ship' ? 'm4' : 'm1';
      const label = 'com.tokenlayer.' + id.slice(3);
      const m1 = retryFixture('m1-jev-bundle'), m4 = retryFixture('m4-jev-bundle');
      const job = host === 'm4' ? m4 : m1;
      const skipped = scenario === 'skipped';
      const lines: string[] = [];
      try {
        expect(job.shell(`${prelude(host, options)}
          echo "<string>$CUR/bin/job</string>" > "$LA/${label}.plist"
          ${skipped ? `mkdir -p "$MARK"; touch "$MARK/${id}"` : ''}`).code).toBe(0);
        let restarted = false, verified = false;
        const outcome = await run({ ...options, clickhouseWindow: true, self: '/repo', apply: true,
          log: line => { if (line.includes('waited=') || line.includes('waiting for')) lines.push(line); },
          exec: async (mac, script, kind, key) => {
            if (key !== id) return { code: 0, out: '' };
            const health = kind === 'verify' && verified;
            expect(mac).toBe(health ? 'm1' : host);
            const fixture = mac === 'm1' ? m1 : m4;
            const result = fixture.shell(script.replace('\nSELF=', `
              sleep() { SECONDS=$((SECONDS + $1)); }
              launchctl() {
                if [[ $1 == kickstart ]]; then touch "$HOME/restarted"; return; fi
                printf '\\tstate = running\\n\\tpid = %s\\n\\tprogram = %s/bin/job\\n' ${restarted ? 42 : 41} "$CUR"
              }
              ping_ok() { pinged=yes; }
              chq() {
                [[ $MAC == m1 ]] || return 1
                if [[ $1 == 'SELECT toUnixTimestamp64Milli(now64(3))' ]]; then
                  [[ ${id} != m1-clickhouse || \${pinged:-} == yes ]] || return 1
                  echo $((500000 + SECONDS * 1000)); return
                fi
                [[ $1 == *"machine = '${host}'"* && $1 == *'ingested_at > now() - 120'* ]] || return 1
                # Last OK arrives while kickstart stops the old PID, in the cutoff millisecond.
                if [[ $1 != *'ingested_at > fromUnixTimestamp64Milli(500000)'* ]]; then echo ok
                elif [[ ${quote(scenario)} == 'error then ok' ]]; then
                  if (( SECONDS < 180 )); then echo error; else echo ok; fi
                fi
              }
              ${health ? `trap 'echo waited=$SECONDS' EXIT` : ''}
              SELF=`));
            restarted = existsSync(join(job.home, 'restarted'));
            if (kind === 'verify') verified = true;
            return result;
          } });
        expect(restarted).toBe(!skipped);
        expect(outcome.ok).toBe(scenario !== 'old only');
        expect(lines.join('\n')).toContain('waited=' + (skipped ? 0 : scenario === 'old only' ? 300 : 180));
        if (!skipped) expect(lines[0]).toContain(`heartbeat from ${host}`);
        expect(existsSync(join(job.home, '.config/tokenlayer/after-merge', options.sha, id))).toBe(outcome.ok);
      } finally { m1.close(); m4.close(); }
    });
  }
}

for (const file of ['usage.js', 'threads-m4.js', 'com.tokenlayer.usage.plist']) {
  for (const code of [7, 0]) {
    test(`rollback backup: partial ${file} copy returning ${code} stops before replacement`, () => {
      const id = file.endsWith('.plist') ? 'm4-usage-plist' : 'm4-usage-bundle';
      const f = retryFixture(id);
      try {
        const result = f.shell(`${prelude('m4', options)}
          mkdir -p "$MARK"
          echo old > "$TL/bin/threads-m4.js"
          cp() {
            if [[ $2 == */${file} ]]; then
              local dest=$3
              if [[ -d $dest ]]; then dest=$dest/${file}; fi
              echo partial > "$dest"; return ${code}
            fi
            command cp "$@"
          }
          set +e
          ( set -e
            ${step(id).apply.join('\n')}
          )
          echo "exit=$?"
          cat "$TL/bin/usage.js" "$TL/bin/threads-m4.js" "$LA/com.tokenlayer.usage.plist"
          [[ ! -e "$B/${file}" ]]`);
        expect(result.out).toMatch(/^exit=[1-9]\d*\nold\nold\nshim$/);
        expect(result.code).toBe(0);
        expect(f.actions()).toEqual(['old']);
      } finally { f.close(); }
    });
  }
}

test('rollback backup: first install has no bundle to save', async () => {
  const f = retryFixture('m4-usage-bundle');
  try {
    rmSync(join(f.home, '.config/tokenlayer/bin/usage.js'));
    expect((await f.install()).ok).toBe(true);
    expect(readFileSync(join(f.home, '.config/tokenlayer/bin/usage.js'), 'utf8')).toBe('built\n');
  } finally { f.close(); }
});

for (const id of ['m4-usage-plist', 'm1-ratchet-live']) {
  test(`${id} retries after the file write, then skips a finished reload`, async () => {
    const f = retryFixture(id);
    try {
      writeFileSync(join(f.home, 'stop'), '');
      expect((await f.install()).failed?.id).toBe(id);
      rmSync(join(f.home, 'stop'));
      expect((await f.install()).ok).toBe(true);
      expect((await f.install()).ok).toBe(true);
      expect(f.actions()).toEqual(['old', 'reload']);
    } finally { f.close(); }
  });
  test(`${id} waits for an active job then reloads once`, async () => {
    const f = retryFixture(id);
    try {
      writeFileSync(join(f.home, 'busy'), '15');
      expect((await f.install()).ok).toBe(true);
      expect(f.lines.filter(l => l.includes('waited 15 s'))).toHaveLength(1);
      expect(f.actions()).toEqual(['old', 'reload']);
    } finally { f.close(); }
  });
  test(`${id} leaves files untouched at the idle deadline`, async () => {
    const f = retryFixture(id);
    const limit = id === 'm4-usage-plist' ? 90 : 300;
    try {
      writeFileSync(join(f.home, 'busy'), String(limit + 5));
      expect((await f.install()).failed?.id).toBe(id);
      expect(readFileSync(join(f.home, 'busy'), 'utf8').trim()).toBe('5');
      expect(f.lines.join('\n')).toContain(`waited ${limit} s`);
      expect(f.lines.join('\n')).toContain('is running: reload skipped');
      expect(existsSync(join(f.home, '.config/tokenlayer/after-merge'))).toBe(false);
      expect(existsSync(join(f.home, '.config/tokenlayer/backups'))).toBe(false);
      expect(readFileSync(join(f.home, 'Library/LaunchAgents/com.tokenlayer.usage.plist'), 'utf8')).toBe('shim\n');
      expect(existsSync(join(f.home, '.config/tokenlayer/ratchet-live/scripts'))).toBe(false);
      expect(f.actions()).toEqual(['old']);
    } finally { f.close(); }
  });
}

test('a second busy period shares the probe budget and offers no rollback for untouched files', async () => {
  const f = retryFixture('m4-usage-plist', 80);
  try {
    writeFileSync(join(f.home, 'busy'), '15');
    const result = await f.install();
    expect(result.failed?.id).toBe('m4-usage-plist');
    expect(result.changed.map(s => s.id)).not.toContain('m4-usage-plist');
    expect(f.lines.filter(l => l.includes('waited 90 s'))).toHaveLength(1);
    expect(existsSync(join(f.home, '.config/tokenlayer/after-merge'))).toBe(false);
    expect(f.actions()).toEqual(['old']);
  } finally { f.close(); }
});

for (const [elapsed, probes] of [[30, 2], [35, 1]] as const) test(`heartbeat deadline at ${elapsed}s limits probes`, async () => {
  const f = retryFixture('m1-ratchet-live');
  try {
    writeFileSync(join(f.home, 'elapsed'), String(elapsed));
    writeFileSync(join(f.home, 'ship_heartbeat_age_s_m1'), '{"value":null}');
    expect((await f.install()).failed?.id).toBe('m1-ratchet-live');
    expect(readFileSync(join(f.home, 'asked'), 'utf8').trim().split('\n')).toHaveLength(probes);
  } finally { f.close(); }
});

for (const mac of ['m1', 'm4']) test(`unreadable heartbeat on ${mac} retries then stops the install`, async () => {
  const f = retryFixture('m1-ratchet-live');
  try {
    writeFileSync(join(f.home, 'awake'), '');
    writeFileSync(join(f.home, 'ship_heartbeat_age_s_' + mac), '{"value":null,"say":"store failed"}');
    expect((await f.install()).failed?.id).toBe('m1-ratchet-live');
    if (mac === 'm1') expect(readFileSync(join(f.home, 'asked'), 'utf8')).not.toContain('m4');
    expect(f.lines.join('\n').match(/store failed/g)?.length).toBeGreaterThan(1);
  } finally { f.close(); }
});

for (const recover of [false, true]) test(`heartbeat ssh timeout records the reason after store retry=${recover}`, async () => {
  const f = retryFixture('m1-ratchet-live');
  try {
    const row = '{"value":"skip","unreadable":"M4 ssh timed out"}';
    if (recover) {
      writeFileSync(join(f.home, 'recover'), '');
      writeFileSync(join(f.home, 'ship_heartbeat_age_s_m1'), '{"value":null,"say":"store failed"}');
    }
    writeFileSync(join(f.home, 'ship_heartbeat_age_s_m4'), row);
    expect((await f.install()).ok).toBe(true);
    const receipt = readFileSync(join(f.home, '.config/tokenlayer/after-merge', options.sha, 'm1-ratchet-live'), 'utf8');
    if (recover) expect(receipt).toContain('store failed');
    expect(receipt).toContain('ship_heartbeat_age_s_m1 12.5');
    expect(receipt).toContain(row);
    expect(receipt).toContain('not measured on M4');
    expect(f.lines.find(l => l.includes('DONE:'))).toContain('M4 ssh timed out');
  } finally { f.close(); }
});

test('a skipped heartbeat names the Mac in the receipt and DONE until a measured retry', async () => {
  const f = retryFixture('m1-ratchet-live');
  const receipt = () => readFileSync(join(f.home, '.config/tokenlayer/after-merge', options.sha, 'm1-ratchet-live'), 'utf8');
  try {
    expect((await f.install()).ok).toBe(true);
    expect(f.lines.find(l => l.includes('DONE:'))).toContain('not measured on M4');
    expect(receipt()).toContain('not measured on M4');
    expect(receipt()).toContain('ship_heartbeat_age_s_m1 12.5');
    f.lines.length = 0;
    writeFileSync(join(f.home, 'awake'), '');
    expect((await f.install()).ok).toBe(true);
    expect(f.lines.join('\n')).not.toContain('not measured on M4');
    expect(receipt()).not.toContain('not measured');
    expect(receipt()).toContain('ship_heartbeat_age_s_m4 12.5');
    expect(f.actions()).toEqual(['old', 'reload']);
  } finally { f.close(); }
});

test('retry after ratchet setup checks the heartbeat without posting twice', async () => {
  const f = retryFixture('m1-ratchet-live');
  try {
    writeFileSync(join(f.home, 'late'), '');
    expect((await f.install()).failed?.id).toBe('m1-ratchet-live');
    rmSync(join(f.home, 'late'));
    expect((await f.install()).ok).toBe(true);
    expect(f.actions()).toEqual(['old', 'reload']);
  } finally { f.close(); }
});

for (const code of [1, 0])
  test(`a run started during the build cannot certify the move, next exit ${code}`, async () => {
    const id = 'm1-jev-bundle', f = retryFixture(id);
    try {
      writeFileSync(join(f.home, 'race'), String(code));
      writeFileSync(join(f.home, 'phase'), 'build');
      expect((await f.install()).ok).toBe(code === 0);
      expect(existsSync(join(f.home, '.config/tokenlayer/after-merge', options.sha, id))).toBe(code === 0);
      expect(readFileSync(join(f.home, 'phase'), 'utf8').trim()).toBe('next');
      expect(f.actions()).not.toContain('killed');
    } finally { f.close(); }
  });

for (const field of ['pid = 77', 'state = xpcproxy'])
  test(`fresh_runs rejects a previous exit during ${field} in one sample`, () => {
    expect(check('m1-jev-bundle', `
      launchctl() { echo sample >> "$HOME/reads"; printf '\\truns = 42\\n\\t${field}\\n\\tlast exit code = 0\\n'; }`, `
      fresh_runs com.tokenlayer.jev 41 && exit 91
      [[ $(wc -l < "$HOME/reads") -eq 1 ]]`)).toBe(0);
  });

test('idle wait counts xpcproxy without a PID as busy', () => {
  expect(check('m4-usage-plist', `
    launchctl() { if (( elapsed < 10 )); then printf '\\tstate = xpcproxy\\n'; fi; }`, `
    wait_idle com.tokenlayer.usage
    [[ $elapsed == 10 ]]`)).toBe(0);
});

test('ratchet rollback restores a missing live folder and explains a missing backup', async () => {
  const f = retryFixture('m1-ratchet-live');
  try {
    await f.install(true);
    const undo = f.lines.find(l => l.startsWith('  m1 m1-ratchet-live: '))!.slice('  m1 m1-ratchet-live: '.length);
    const live = join(f.home, '.config/tokenlayer/ratchet-live');
    rmSync(live, { recursive: true });
    expect(f.shell(undo).code).toBe(0);
    expect(existsSync(live)).toBe(true);
    expect(f.shell(undo).out).toContain('backups/after-merge-');
  } finally { f.close(); }
});

for (const id of ['m1-jev-bundle', 'm4-jev-bundle', 'm4-usage-bundle'])
  test(`${id} checks marked bytes, retires the marker on rollback and reinstalls`, async () => {
    const f = retryFixture(id);
    try {
      const bin = join(f.home, '.config/tokenlayer/bin');
      const file = join(bin, id.includes('usage') ? 'usage.js' : 'jev.js');
      expect((await f.install(true)).failed?.id).toBe('m4-drift');
      const undo = f.lines.find(l => l.startsWith(`  ${step(id).mac} ${id}: `))!.split(': ')[1];
      expect((await f.install()).ok).toBe(true);
      expect(f.actions()).toEqual(['old', 'kickstart']);
      expect(f.shell(undo).code).toBe(0);
      expect(readFileSync(file, 'utf8')).toBe('old\n');
      expect(existsSync(join(bin, '..', 'after-merge', options.sha, id))).toBe(false);
      expect((await f.install()).ok).toBe(true);
      expect(readFileSync(file, 'utf8')).toBe('built\n');
      for (const path of id.includes('usage') ? [file, join(bin, 'threads-m4.js')] : [file]) {
        writeFileSync(path, 'wrong');
        expect((await f.install()).ok).toBe(true);
        expect(readFileSync(path, 'utf8')).toBe('built\n');
      }
    } finally { f.close(); }
  });

test('usage ignores pre-reload bytes but catches a new shim failure even outside the last five lines', () => {
  const usage = step('m4-usage-plist');
  const verify = (line: string, rotate = false) => check(usage.id, `
    plutil() { echo /opt/homebrew/bin/bun; }
    launchctl() { printf '\\tprogram = /opt/homebrew/bin/bun\\n\\truns = 1\\n\\tlast exit code = 0\\n'; }
    # GNU stat in CI uses different format codes from the Macs.
    if [[ $OSTYPE == linux* ]]; then
      stat() { command stat -c "\${2//%z/%s}" "$3"; }
    fi
    log=$HOME/Library/Logs/tokenlayer/usage.log
    echo 'vp: old error' > "$log"
    BEFORE=$(${usage.capture})
    ${rotate ? 'mv "$log" "$log.old"' : ''}
    echo ${quote(line)} >> "$log"`);
  expect(verify('fresh')).toBe(0);
  expect(verify('vp: new error\n1\n2\n3\n4\n5')).toBe(1);
  expect(verify('vp: new log after rotation', true)).toBe(1);
});

test('ClickHouse settings can converge on the last retry but a persistent mismatch fails', () => {
  const verify = (ready: number) => check('m1-clickhouse-config', `
    bun() { :; }
    stat() { echo 600; }
    chq() {
      [[ $elapsed -ge ${ready} ]] || { echo pending; return; }
      case "$1" in
        *max_memory_usage_for_user*) echo 5368709120 ;;
        *max_memory_usage*) [[ -n \${2:-} ]] && echo 0 || echo ${2 * 1024 ** 3} ;;
        *max_concurrent_queries_for_user*) echo 8 ;;
        *max_threads*) echo 2 ;;
        *max_bytes_before_external*) echo 536870912 ;;
        *max_bytes_ratio*) echo 0 ;;
        *max_server_memory_usage_to_ram_ratio*) echo 0.25 ;;
        *max_temporary*|*max_server_memory_usage*) echo 8589934592 ;;
        *max_concurrent_queries*) echo 12 ;;
        *mark_cache_size*) echo 268435456 ;;
        *uncompressed_cache_size*) echo 67108864 ;;
        *optimize_read*) echo true ;;
        *uptime*) echo 60 ;;
        *) return 1 ;;
      esac
    }`);
  expect(verify(30)).toBe(0);
  expect(verify(31)).toBe(1);
});

test('repoint rewrites mixed checkout and exact release paths, preserving unrelated strings', () => {
  const root = '/h/.config/tokenlayer/app';
  const old = root + '/' + 'B'.repeat(40);
  const xml = (...paths: string[]) => paths.map(p => `<string>${p}</string>`).join('');
  const keep = [old + '0', old + '-copy/src', '/other' + old, root + '/current'];
  expect(repoint(xml('/repo/src', old, old + '/bin/job', ...keep), '/repo', root + '/current'))
    .toEqual(xml(root + '/current/src', root + '/current', root + '/current/bin/job', ...keep));
});

test('a release-pinned ship gets backed up, repointed, linted and reloaded even with an old success marker', async () => {
  const ship = step('m4-ship');
  const setup = `
    cp scripts/deploy/pin.ts "$APP/scripts/deploy/"
    echo 'export function replaceService() { console.log("reload") }' > "$APP/scripts/deploy/launchd.ts"
    p="$LA/com.tokenlayer.ship.plist"
    echo "<string>$TL/app/${'b'.repeat(40)}/src/ship/main.ts</string>" > "$p"
    echo "<string>$CUR/bin/job</string>" >> "$p"
    plutil() { [[ $1 == -lint ]] && grep -Fq "$CUR/" "$2" && echo lint; }
    launchctl() { printf '\\tstate = running\\n\\tpid = 42\\n\\tprogram = %s/bin/job\\n' "$CUR"; }`;
  expect(check(ship.id, setup, ship.verify)).toBe(1);
  let probe = '';
  await run({ ...options, apply: false, self: '/repo', log() {}, exec: async (_, script, kind, id) => {
    if (kind === 'probe' && id === ship.id && script.includes('$MARK/')) probe = script;
    return { code: 0, out: '' };
  } });
  expect(probe).toContain('$MARK/m4-ship');
  expect(check(ship.id, setup + '\nmkdir -p "$MARK"; touch "$MARK/m4-ship"', probe)).toBe(1);
  expect(check(ship.id, setup, `
    { ${ship.apply.join('\n')}
    } > "$HOME/actions"
    grep -Fq '/app/${'b'.repeat(40)}/' "$B/com.tokenlayer.ship.plist"
    [[ $(tail -2 "$HOME/actions") == $'lint\\nreload' ]]
    ${ship.verify}`)).toBe(0);
});

// A fake setup.sh and launchd for one scheduled job. Its drift exits 1 for the ClickHouse job, as it does outside a window.
const scheduled = (name: string, interval?: number, loaded = '$CUR') => `
    ${interval ? `echo "<string>$CUR/bin/job</string><integer>${interval}</integer>" > "$LA/com.tokenlayer.${name}.plist"` : ''}
    cat > "$APP/scripts/deploy/setup.sh" <<'SETUP'
#!/bin/bash
p="$HOME/Library/LaunchAgents/com.tokenlayer.${name}.plist"
echo "$*" >> "$HOME/actions"
if [[ $1 == drift ]]; then
  if grep -q '<integer>900<' "$p"; then echo 'ok    ${name}'; else echo 'DRIFT ${name}:'; fi
  echo 'DRIFT clickhouse:'; exit 1
fi
echo "<string>$HOME/.config/tokenlayer/app/current/bin/job</string><integer>900</integer>" > "$p"
SETUP
    chmod +x "$APP/scripts/deploy/setup.sh"
    echo 'export function replaceService(label) { console.log("reload " + label) }' > "$APP/scripts/deploy/launchd.ts"
    launchctl() { [[ $1 != print ]] || printf '\\tprogram = %s/bin/job\\n' "${loaded}"; }`;

for (const name of ['hubupdate', 'agy-quota', 'usage-daily', 'forecast', 'modelcheck'])
  test(`${name} is rendered from its template when that changed, only reloaded when it matches, and never kickstarted`, () => {
    const job = step(`m1-${name}`);
    expect(check(job.id, scheduled(name, 3600))).toBe(1);
    expect(check(job.id, scheduled(name, 900, '$REPO'))).toBe(1);
    expect(check(job.id, scheduled(name, 3600), `
      ${job.apply.join('\n')}
      grep -q '<integer>3600<' "$B/com.tokenlayer.${name}.plist"
      grep -qx '${name} m1' "$HOME/actions"
      ${job.verify}`)).toBe(0);
    expect(check(job.id, scheduled(name, 900), `
      # macOS bash 3.2 does not stop on a failed [[ ]], and no bash stops on a failed "!", so exit by hand.
      [[ $(${job.apply.join('\n')}) == 'reload com.tokenlayer.${name}' ]] || exit 95
      ! grep -qx '${name} m1' "$HOME/actions" || exit 94
      ${job.verify}`)).toBe(0);
    expect(job.apply.join('\n')).not.toContain('kickstart');
  });

for (const name of ['hubupdate', 'agy-quota', 'usage-daily', 'forecast', 'modelcheck'])
  test(`${name} is not reloaded while it is running, because a reload would kill that run`, () => {
    const job = step(`m1-${name}`);
    const launchd = (pid: string) => `${scheduled(name, 900)}
      launchctl() { [[ $1 != print ]] || printf '\\tprogram = %s/bin/job\\n${pid}' "$CUR"; }`;
    expect(check(job.id, launchd('\\tpid = 4242\\n'), `
      out=$(set -e; ${job.apply.join('\n')}) && exit 93
      [[ $out != *'reload com.tokenlayer.${name}'* && $out == *'com.tokenlayer.${name} is running'* ]] || exit 95
      ! grep -qx '${name} m1' "$HOME/actions" || exit 94
      ${job.verify}`)).toBe(0);
    expect(check(job.id, `${scheduled(name, 900)}
      launchctl() { if [[ $1 == print && $elapsed -lt 10 ]]; then printf '\\tpid = 4242\\n'; fi; }`, `
      out=$(${job.apply.join('\n')})
      [[ $out == *'waited 10 s'*'reload com.tokenlayer.${name}' ]] || exit 95`)).toBe(0);
    expect(check(job.id, launchd(''), `
      [[ $(${job.apply.join('\n')}) == 'reload com.tokenlayer.${name}' ]]`)).toBe(0);
  });

for (const name of ['hubupdate', 'agy-quota', 'usage-daily', 'forecast', 'modelcheck'])
  test(`${name} is left alone and its step fails when the drift scan stops before naming any job`, () => {
    const job = step(`m1-${name}`);
    // One malformed plist makes plutil throw, so jobs.ts exits 1 without a line for any job. This job's own plist matches.
    expect(check(job.id, `${scheduled(name, 900)}
      cat > "$APP/scripts/deploy/setup.sh" <<'SETUP'
#!/bin/bash
echo "$*" >> "$HOME/actions"
if [[ $1 == drift ]]; then echo 'error: plutil: Unexpected character at line 1' >&2; exit 1; fi
SETUP
      launchctl() { printf '\\tprogram = %s/bin/job\\n\\tpid = 4242\\n' "$CUR"; }`, `
      set +e; out=$(set -e; { ${job.apply.join('\n')}
      } 2>&1); rc=$?; set -e
      ! grep -qx '${name} m1' "$HOME/actions" || exit 94
      [[ $out != *reload* ]] || exit 95
      [[ $rc != 0 && $out == *'no drift result for ${name}'* ]] || exit 96`)).toBe(0);
  });

test('an optional job that is not installed is skipped, never created', () => {
  for (const name of ['forecast', 'modelcheck']) {
    const job = step(`m1-${name}`);
    expect(check(job.id, '', job.done)).toBe(0);
    expect(check(job.id, '')).toBe(0);
  }
});

test('a required job that is not installed stops the run at its own step, before anything is rendered', () => {
  for (const name of ['hubupdate', 'agy-quota', 'usage-daily']) {
    const job = step(`m1-${name}`);
    expect(job.done).toBeUndefined();
    expect(check(job.id, scheduled(name), `
      set +e; (set -e; ${job.apply.join('\n')}) 2>/dev/null; rc=$?; set -e
      [[ $rc != 0 && ! -e "$LA/com.tokenlayer.${name}.plist" ]]`)).toBe(0);
    expect(check(job.id, `${scheduled(name)}\nexec 2>/dev/null`)).toBe(1);
  }
});

test('the hubupdate template has no run at load, so a render or reload never starts an update', () => {
  expect(readFileSync('launchd/com.tokenlayer.hubupdate.plist.template', 'utf8')).not.toContain('RunAtLoad');
});
