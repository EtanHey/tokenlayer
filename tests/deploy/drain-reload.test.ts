import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plan, prelude, quote } from '../../scripts/after-merge-install';

const options = { sha: 'a'.repeat(40), stamp: new Date().toISOString().replace(/[-:]|\.\d+/g, ''), clickhouse: 'unused' };
const job = plan(options).find(s => s.id === 'm1-drain')!;

// PID 42 starts another pass before the first print after 41 exits. Never boot out either pass.
function simulate(mode: 'stale' | 'ship' | 'failed' | 'slow' | 'rollback' | 'pin' | 'use') {
  const home = mkdtempSync(join(tmpdir(), 'drain-reload-'));
  try {
    const body = mode === 'pin' || mode === 'use' ? `
      echo 'if (process.argv.slice(4).join(" ") !== "--restart com.tokenlayer.ship") process.exit(98)' > "$APP/scripts/deploy/pin.ts"
      sed 's|^export PATH=.*|export PATH="$HOME/bin:/usr/bin:/bin"|' scripts/deploy/setup.sh > "$APP/scripts/deploy/setup.sh"
      /bin/bash "$APP/scripts/deploy/setup.sh" ${mode} ${options.sha} --restart com.tokenlayer.ship com.tokenlayer.drain
    ` : mode === 'ship' ? `bun -e 'import {installJob} from "./scripts/deploy/jobs"; await installJob("drain","m1")'`
      : mode === 'rollback' ? job.rollback : job.apply.join('\n');
    const r = spawnSync('/bin/bash', ['-c', `${prelude('m1', options)}
      BEFORE=41
      mkdir -p "$LA" "$B" "$CUR" "$APP" "$HOME/bin"
      mkdir -p "$APP/scripts/deploy" "$HOME/.local/state/tokenlayer/drain"
      ln -s "$PWD/scripts/deploy/jobs.ts" "$APP/scripts/deploy/jobs.ts"
      cp scripts/deploy/pin.ts scripts/deploy/launchd.ts "$APP/scripts/deploy/"
      printf '#!/bin/bash\\nexec "%s" "$@"\\n' ${quote(process.execPath)} > "$HOME/bin/bun"
      touch "$CUR/.tokenlayer-commit"
      echo "<string>$${mode === 'failed' ? 'CUR' : 'REPO'}/src/drain/main.ts</string>" > "$LA/com.tokenlayer.drain.plist"
      cp "$LA/com.tokenlayer.drain.plist" "$B/"
      echo 41 > "$HOME/pid"
      cat > "$HOME/bin/launchctl" <<'CTL'
#!/bin/bash
pid=$(cat "$HOME/pid")
case "$1" in
  print) [[ $pid != gone ]] || exit 113
    if [[ -n $pid ]]; then printf '\\tpid = %s\\n' "$pid"; fi ;;
  kill) echo "$2 $pid" >> "$HOME/log"
    [[ $2 == SIGTERM && ${mode} != failed ]] || exit 1
    if [[ $pid == 41 ]]; then echo 42 > "$HOME/pid"
    elif [[ ${mode} != slow ]]; then echo > "$HOME/pid"; fi ;;
  kickstart) [[ $2 != -k ]] || exit 98; echo "start:$pid" >> "$HOME/log" ;;
  bootout|bootstrap)
    if [[ $1 == bootout ]]; then echo "bootout:$pid" >> "$HOME/log"; fi
    bun -e 'import {flockLock} from "./src/lib/flock"; const free = flockLock(require("os").homedir() + "/.local/state/tokenlayer/drain/drain.lock"); process.exit(free ? 0 : 1)'
    free=$?
    if [[ $1 == bootout ]]; then
      [[ $free == 1 ]] || exit 97
      echo gone > "$HOME/pid"
    else
      [[ $free == 0 ]] || exit 97
      echo bootstrap >> "$HOME/log"
    fi ;;
  *) exit 98 ;;
esac
CTL
      printf '#!/bin/bash\\nexit 0\\n' > "$HOME/bin/plutil"
      chmod +x "$HOME/bin/"*
      export PATH="$HOME/bin:/usr/bin:/bin"
      echo 'let t=0; Date.now=()=>t; Bun.sleep=async ms=>{ t+=ms; };' > "$HOME/clock.ts"
      bun() { ${quote(process.execPath)} --preload "$HOME/clock.ts" "$@"; }
      trap 'cat "$HOME/log" 2>/dev/null || true' EXIT
      ${body.replaceAll('/opt/homebrew/bin/bun', 'bun')}
    `], { encoding: 'utf8', env: { HOME: home } });
    return { status: r.status, out: r.stdout + r.stderr };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

for (const mode of ['stale', 'ship', 'rollback'] as const) test(`${mode} waits for the KeepAlive replacement before unloading drain`, () => {
  const r = simulate(mode);
  expect(r.out).toContain('SIGTERM 41\nSIGTERM 42\nbootout:\nbootstrap');
  expect(r.status).toBe(0);
});

test('failed drain signal identifies the command and recovery', () => {
  const r = simulate('failed');
  expect(r.status).toBe(1);
  expect(r.out).toMatch(/launchctl kill SIGTERM.*Check launchd and retry/);
});

test('a slow replacement stops the reload before bootout', () => {
  const r = simulate('slow');
  expect(r.status).toBe(1);
  expect(r.out).toContain('SIGTERM 41\nSIGTERM 42\n');
  expect(r.out).toContain('Drain exit unconfirmed after 30 seconds');
  expect(r.out).not.toContain('bootout:');
}, 15000);

for (const mode of ['pin', 'use'] as const) test(`setup.sh ${mode} keeps drain out of forced restarts`, () => {
  const r = simulate(mode);
  expect(r.out).toContain('SIGTERM 41\nstart:42');
  expect(r.status).toBe(0);
});
