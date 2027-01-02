import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plan, prelude } from '../../scripts/after-merge-install';
import { drift, jobs } from '../../scripts/deploy/jobs';

const options = { sha: 'a'.repeat(40), stamp: new Date().toISOString().replace(/[-:]|\.\d+/g, ''), clickhouse: 'unused' };
const label = 'com.tokenlayer.forecast';
function fixture(run: (shell: (body: string) => number, home: string, file: string) => void) {
  const home = mkdtempSync(join(tmpdir(), 'retire-'));
  try {
    mkdirSync(join(home, 'Library/LaunchAgents'), { recursive: true });
    const file = join(home, 'Library/LaunchAgents', label + '.plist');
    const shell = (body: string) => spawnSync('/bin/bash', ['-c', `${prelude('m1', options)}
      elapsed=0
      sleep() { elapsed=$((elapsed + $1)); (( elapsed <= 60 )) || exit 98; }
      launchctl() {
        case "$1" in
          list) [[ ! -f unreadable ]] || return 1
                echo "- 0 ${label}-other"
                if [[ -f loaded ]]; then echo "- 0 ${label}"; fi ;;
          print) [[ -f loaded ]] || return 113
                 if [[ -f busy && $elapsed -lt $(cat busy) ]]; then printf '\\tpid = 42\\n'; fi ;;
          bootout) [[ $2 == "$D/${label}" && -f loaded ]] || exit 97
                   if [[ -f busy && $elapsed -lt $(cat busy) ]]; then exit 96; fi
                   mv loaded stopped ;;
          bootstrap) [[ $2 == "$D" && -f $3 && ! -f loaded ]] || exit 95
                     touch loaded ;;
          *) exit 94 ;;
        esac
      }
      ${body}`], { cwd: home, env: { HOME: home } }).status!;
    run(shell, home, file);
  } finally { rmSync(home, { recursive: true, force: true }); }
}
const step = () => plan(options).find(s => s.id === 'm1-forecast-retired')!;

test('retire an idle job before drift and restore its original plist exactly once', () => fixture((shell, home, file) => {
  mkdirSync(join(home, '.config/tokenlayer'), { recursive: true });
  writeFileSync(join(home, '.config/tokenlayer/drift-ignore'), Object.keys(jobs).filter(n => n !== 'forecast').map(n => 'com.tokenlayer.' + n).join('\n'));
  writeFileSync(file, 'original');
  const check = () => drift({ home, machine: 'm1' });
  expect(check().lines.join('\n')).toContain('DRIFT forecast: no template');
  const s = step();
  expect(shell('touch loaded; echo 10 > busy')).toBe(0);
  expect(shell(s.done!)).not.toBe(0);
  expect(shell(s.apply.join('\n'))).toBe(0);
  expect(shell(s.verify)).toBe(0);
  expect(check().drifted).toBe(false);
  expect(shell(s.rollback)).toBe(0);
  expect(shell(s.rollback)).toBe(0);
  expect(readFileSync(file, 'utf8')).toBe('original');
  expect(existsSync(join(home, 'loaded'))).toBe(true);
}));

test('busy timeout leaves the job intact, rollback and retry work between bootout and move', () => fixture((shell, home, file) => {
  const s = step();
  writeFileSync(file, 'original');
  expect(shell('touch loaded; echo 65 > busy\n' + s.apply.join('\n'))).toBe(1);
  expect(shell(s.rollback)).toBe(0);
  expect(existsSync(join(home, 'loaded'))).toBe(true);
  expect(shell('echo 0 > busy; mv() { if [[ $1 == loaded ]]; then command mv "$@"; else return 42; fi; }\n' + s.apply.join('\n'))).toBe(42);
  expect(existsSync(join(home, 'loaded'))).toBe(false);
  expect(shell(s.verify)).not.toBe(0);
  expect(shell(s.rollback)).toBe(0);
  expect(existsSync(join(home, 'loaded'))).toBe(true);
  expect(shell('mv loaded stopped\n' + s.apply.join('\n'))).toBe(0);
  expect(shell(s.verify)).toBe(0);
  expect(shell(s.rollback)).toBe(0);
  expect(readFileSync(file, 'utf8')).toBe('original');
}));

test('absence needs a readable list and no loaded job, even with a marker', () => fixture((shell, home, file) => {
  const s = step();
  expect(shell(s.done!)).toBe(0);
  expect(shell(s.rollback)).toBe(0);
  expect(existsSync(file)).toBe(false);
  expect(shell('touch unreadable\n' + s.done)).not.toBe(0);
  expect(shell(s.verify)).not.toBe(0);
  expect(shell(s.apply.join('\n'))).not.toBe(0);
  expect(shell('mv unreadable loaded\n' + s.markerValid)).not.toBe(0);
  expect(shell(s.apply.join('\n'))).toBe(0);
  expect(shell(s.verify)).toBe(0);
  expect(existsSync(join(home, 'loaded'))).toBe(false);
}));
