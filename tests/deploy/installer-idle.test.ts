import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { plan, prelude } from '../../scripts/after-merge-install';
import { replaceService } from '../../scripts/deploy/launchd';

const opts = { sha: 'a'.repeat(40), stamp: '20261228T000000Z', clickhouse: 'unused' };
const job = plan(opts).find(s => s.id === 'm1-hubupdate')!;
const label = job.idleJob!;
const helpers = prelude(job.mac, opts);

// Run only the final command. Hand the reload back to JS so replaceService
// consumes the next inspection through its injected launchctl.
async function reload(samples: string[], drift: 'ok' | 'DRIFT' = 'ok') {
  const command = job.apply.at(-1)!;
  const [guard, actions] = command.split('then "$APP/scripts/deploy/setup.sh"');
  expect(actions).toContain('replaceService');
  const script = `
    set -euo pipefail
    D=gui/fixture
    ${helpers.slice(helpers.indexOf('idle_waited=0'), helpers.indexOf('beat_ok()'))}
    drift_state() { echo ${drift}; }
    sleep() { :; }
    exec 3>&1
    launchctl() {
      [[ $1 == print && $2 == "$D/${label}" ]] || exit 99
      read -r sample || sample=error
      echo "print $sample" >&3
      case "$sample" in
        error) return 5 ;;
        denied) echo 'Permission denied' >&2; return 1 ;;
        absent) return 113 ;;
        missing) echo 'Could not find service "fixture"' >&2; return 1 ;;
        *) printf '\\tstate = %s\\n' "$sample" ;;
      esac
    }
    ${guard}then echo render; else echo reload; fi`;
  const result = spawnSync('/bin/bash', ['-c', script], {
    env: { PATH: '/usr/bin:/bin' }, input: samples.join('\n') + '\n', encoding: 'utf8',
  });
  const events = result.stdout.trim().split('\n');
  if (events.at(-1) === 'reload') {
    let next = events.filter(e => e.startsWith('print ')).length;
    let stopped = false;
    await replaceService(label, 'fixture.plist', ([op]) => {
      if (op === 'print') {
        const state = stopped ? 'absent' : samples[next++];
        events.push('print ' + state);
        if (state === 'missing') return { status: 1, stderr: 'Could not find service "fixture"' };
        return { status: state === 'absent' ? 113 : 0, stderr: '', stdout: '\tstate = ' + state };
      }
      events.push(op!);
      if (op === 'bootout') stopped = true;
      return { status: 0, stderr: '' };
    }, async () => {});
  }
  return { code: result.status, events };
}

test('final wait never boots out a running interval job after a print error', async () => {
  const { code, events } = await reload(['running', 'error', 'running', 'waiting', 'waiting']);
  expect(events.filter(e => e.startsWith('print ') || e === 'bootout').slice(0, 6)).toEqual([
    'print running', 'print error', 'print running', 'print waiting', 'print waiting', 'bootout',
  ]);
  expect(code).toBe(0);
});

for (const sample of ['absent', 'missing']) {
  test(`unregistered interval job (${sample}) can bootstrap immediately`, async () => {
    expect(await reload([sample, sample])).toEqual({
      code: 0, events: [`print ${sample}`, 'reload', `print ${sample}`, 'bootstrap'],
    });
  });
}

test('a persistent inspection failure blocks both reload and render at the deadline', async () => {
  for (const drift of ['ok', 'DRIFT'] as const) {
    const { code, events } = await reload(Array(13).fill('denied'), drift);
    expect(code).toBe(1);
    expect(events).toEqual([...Array(13).fill('print denied'), `${label}: waited 60 s`,
      `${label} could not be inspected: reload skipped`]);
  }
});

test('drift renders once the job is idle, while continuous activity exhausts the same budget', async () => {
  expect(await reload(['xpcproxy', 'waiting'], 'DRIFT')).toEqual({
    code: 0, events: ['print xpcproxy', 'print waiting', `${label}: waited 5 s`, 'render'],
  });
  const busy = await reload(Array(13).fill('running'));
  expect(busy.code).toBe(1);
  expect(busy.events.at(-1)).toBe(`${label} is running: reload skipped`);
});
