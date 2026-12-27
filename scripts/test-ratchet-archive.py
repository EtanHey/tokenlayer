"""Run the actual workflow shell against >32 MiB trees, without installs or suites."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import textwrap
from tempfile import TemporaryDirectory

REPO = Path.cwd()
BASE = 'b86639695423aefd8d500a94665080a717818133'
workflow = (REPO / '.github/workflows/ci.yml').read_text()


def shell(name):
    """The one step of that name, up to the next step."""
    assert workflow.count(f'      - name: {name}\n') == 1, name
    return textwrap.dedent(workflow.split(f'      - name: {name}\n', 1)[1]
                           .split('        run: |\n', 1)[1].split('\n      - ', 1)[0] + '\n')


step = shell('Ratchet (trusted base versus this PR)')
measure_step = shell('Measure the ratchet rows (trusted base versus this PR)')
old_table = subprocess.check_output(['git', 'show', f'{BASE}:ratchet/table.mjs'])
new_table = (REPO / 'ratchet/table.mjs').read_bytes()
real_git, real_tar, real_bun = shutil.which('git'), shutil.which('tar'), shutil.which('bun')

with TemporaryDirectory(prefix='ratchet-archive-') as tmp:
    root = Path(tmp)
    bins = root / 'bin'
    bins.mkdir()
    # Only the synthetic fixture's dependency-free install is stubbed. Git, tar, Bun's list of
    # test files, Node, judge, guard and row execution all run for real through the CI shell.
    shims = {
        'bun': f'if test "$*" = "install --frozen-lockfile"; then exit 0; fi\ntest "$1" = test || exit 91\nexec {real_bun} "$@"\n',
        'git': f'''if test "$1" = archive && test "${{ARCHIVE_FAULT:-}}" = trusted-git; then exit 70; fi
case "$*" in
  *archive*--output=*)
    if test "${{ARCHIVE_FAULT:-}}" = git; then
      for arg in "$@"; do case "$arg" in --output=*) printf partial > "${{arg#--output=}}";; esac; done
      exit 71
    fi;;
esac
exec {real_git} "$@"\n''',
        'tar': f'''if test "$1 $2" = '-x -C' && test "${{ARCHIVE_FAULT:-}}" = trusted-tar; then
  touch "$3/partial-trusted-extraction"
  exit 74
fi
if test "$1 $2" = '-x -f' && test "${{ARCHIVE_FAULT:-}}" = tar; then
  touch "$5/partial-extraction"
  exit 72
fi
exec {real_tar} "$@"\n''',
    }
    for name, body in shims.items():
        (bins / name).write_text('#!/bin/sh\n' + body)
        (bins / name).chmod(0o755)
    tree = root / 'tree'
    tree.mkdir()

    def git(*args):
        return subprocess.check_output([real_git, *args], cwd=tree).decode().strip()

    def put(path, value, mode=None):
        target = tree / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(value if isinstance(value, bytes) else value.encode())
        if mode:
            target.chmod(mode)

    git('init', '-q', '--template=')
    for path in ('ratchet/table.mjs', 'ratchet/guard.mjs', 'ratchet/run-rows.mjs',
                 'ratchet/bun-path.mjs', 'ratchet/paired.mjs', 'ratchet/ci-unit-suite.mjs',
                 'ratchet/ci-unit-serial-files.json', 'scripts/bench-redact.ts',
                 'src/lib/local-clickhouse.ts', 'src/lib/egress.ts', 'src/lib/clickhouse.ts', 'src/lib/redact.ts'):
        put(path, (REPO / path).read_bytes())
    put('ratchet/table.mjs', old_table)
    put('tests/fixtures/control', 'fixture\n')
    for name in ('a', 'b'):
        put(f'tests/{name}.test.ts', "import { test } from 'bun:test';\ntest('one', () => {});\n")
    put('.gitignore', '.local/\n')
    put('bytes-crlf', b'original\r\n\x00\xff')
    put('executable', '#!/bin/sh\nexit 0\n', 0o755)
    (tree / 'link').symlink_to('bytes-crlf')
    # Large tracked assets must be measured too: no path exclusions or cap bump.
    with (tree / 'large-asset').open('wb') as f:
        f.truncate(33 * 1024 * 1024)
    probe = r'''import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const git = (...args) => {
  const p = spawnSync('git', args, { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr); return p.stdout.trim();
};
if (process.env.TOKENLAYER_CH_TIMING_LABEL === 'base') {
  assert.equal(git('rev-parse', 'HEAD'), process.env.EXPECTED_MEASURED);
  assert.equal(git('ls-files', '--stage'), process.env.EXPECTED_INDEX);
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '');
  for (const line of git('ls-files', '--stage').split('\n')) {
    const [, , blob, , path] = /^(\d+) (\w+) (\d+)\t(.*)$/.exec(line);
    if (path === 'link') continue; // diff-files verifies the symlink target and mode.
    assert.equal(git('hash-object', '--no-filters', path), blob, path);
  }
  const runner = process.env.RATCHET_SUITE_RUNNER;
  assert.ok(runner.includes('/.local/trusted-'));
  assert.equal(createHash('sha256').update(readFileSync(runner)).digest('hex'), process.env.EXPECTED_RUNNER);
}
console.log('1');
'''
    put('probe.mjs', probe)
    rows = {'schema': 1, 'rows': [{'id': 'archive-parity', 'metric': 'full source parity',
            'command': 'node probe.mjs', 'kind': 'unit', 'runner': 'ci',
            'direction': 'min', 'ceiling': 1, 'timeout_s': 10}]}
    put('ratchet/rows.json', json.dumps(rows))
    git('add', '.')

    def commit(message):
        git('add', '.')
        git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', 'commit', '-qm', message)
        return git('rev-parse', 'HEAD')

    old = commit('old archive transport')
    put('ratchet/table.mjs', old_table + b'// unknown trusted judge variant\n')
    unknown = commit('unknown buffered judge')
    put('ratchet/table.mjs', new_table)
    new = commit('disk archive transport') if new_table != old_table else old
    # Policy and measurement are deliberately different refs, as on stacked PRs.
    put('policy-only', 'excluded from measured SHA, retained in policy SHA\n')
    policy = commit('policy context')
    put('ratchet/table.mjs', "throw Error('CANDIDATE_JUDGE_EXECUTED');\n")
    put('ratchet/guard.mjs', "throw Error('CANDIDATE_GUARD_EXECUTED');\n")
    put('ratchet/ci-unit-suite.mjs', "throw Error('CANDIDATE_RUNNER_EXECUTED');\n")
    put('hashlib.py', "raise RuntimeError('CANDIDATE_HASHLIB_EXECUTED')\n")

    def handed_over(measured, head, parallel=('a', 'b')):
        # What the six suite jobs hand over. The real runner checks it before the judge starts.
        files = {'parallel': {f'tests/{name}.test.ts': [1, 0] for name in parallel}, 'browser': {}, 'serial-rest': {}}
        return {f'RATCHET_SUITE_{side}_{phase}'.upper().replace('-', '_'): json.dumps(
                    {'version': 1, 'side': side, 'phase': phase, 'commit': commit, 'pass': len(files[phase]), 'files': files[phase]})
                for side, commit in (('base', measured), ('candidate', head)) for phase in files}

    def measured_rows(label, env, expected=0, error=None):
        # What the job property hands over, made by the step's own shell.
        output = root / 'measured'
        output.write_text('')
        result = subprocess.run(['bash', '-c', measure_step], cwd=tree, env={**env, 'GITHUB_OUTPUT': str(output)},
                                capture_output=True, text=True, timeout=30)
        assert not list((tree / '.local').iterdir()), (label, 'scratch leaked', result.stderr)
        assert (result.returncode == 0) == (expected == 0), (label, result.returncode, result.stdout, result.stderr)
        assert 'CANDIDATE_' not in result.stderr, (label, result.stderr)
        record = output.read_text()
        assert not (expected and record), (label, record)
        if error:
            assert error in result.stderr, (label, result.stderr)
        return record.removeprefix('record=').rstrip('\n')

    def run(label, base, measured, fault='', weakened=False, expected=0, error=None, suites=None, measuring=False, record=None):
        # Capture the complete expected measured index directly from Git.
        index = git('ls-tree', '-r', measured).replace(' blob ', ' ').splitlines()
        index = '\n'.join(line.split('\t')[0] + ' 0\t' + line.split('\t')[1] for line in index)
        event = root / 'event.json'
        event.write_text('{}')
        env = {**os.environ, **handed_over(measured, git('rev-parse', 'HEAD')), **(suites or {}), 'PATH': str(bins) + os.pathsep + os.environ['PATH'],
               'RATCHET_BASE_REF': base, 'RATCHET_MEASURE_REF': measured,
               'EXPECTED_MEASURED': measured, 'EXPECTED_INDEX': index,
               'EXPECTED_RUNNER': hashlib.sha256((REPO / 'ratchet/ci-unit-suite.mjs').read_bytes()).hexdigest(),
               'GITHUB_EVENT_PATH': str(event), 'GITHUB_OUTPUT': '', 'GITHUB_STEP_SUMMARY': '',
               'ARCHIVE_FAULT': fault}
        put('ratchet/rows.json', json.dumps(rows) if not weakened else json.dumps({**rows, 'rows': [{**rows['rows'][0], 'ceiling': 0}]}))
        if measuring:
            measured_rows(label, env, expected, error)
            print(f'{label}: red, and nothing handed over; scratch=empty')
            return
        # A judge from before the measured rows gets none, and runs the row itself.
        rows_record = measured_rows(label, {**env, 'ARCHIVE_FAULT': ''})
        assert bool(rows_record) == ('RATCHET_ROWS_RECORD' in git('show', f'{base}:ratchet/table.mjs')), (label, rows_record)
        env['RATCHET_ROWS_RECORD'] = rows_record if record is None else record
        result = subprocess.run(['bash', '-c', step], cwd=tree, env=env, capture_output=True, text=True, timeout=30)
        # All directories owned by the workflow/judge must be removed, even on error.
        leftovers = list((tree / '.local').iterdir())
        assert not leftovers, (label, 'scratch leaked', leftovers, result.stderr)
        assert (result.returncode == 0) == (expected == 0), (label, result.returncode, result.stdout, result.stderr)
        if error:
            assert error in result.stderr, (label, result.stderr)
        if not expected:
            assert '| archive-parity | full source parity | 1 | 1 | 1 | +0 | PASS |' in result.stdout, (label, result.stdout, result.stderr)
        assert 'CANDIDATE_' not in result.stderr, (label, result.stderr)
        print(f'{label}: exit={result.returncode}; full source/index/SHA/modes parity={"PASS" if not expected else "NOT_REACHED"}; scratch=empty')

    run('bootstrap >32 MiB', old, old)
    run('steady state >32 MiB', new, new)
    run('unknown buffered judge refused', unknown, old, expected=1, error='unknown buffered judge')
    run('distinct policy/measured refs', policy, new)
    run('main suite result missing', policy, new, expected=1, error='no serial-rest result for base',
        suites={'RATCHET_SUITE_BASE_SERIAL_REST': ''})
    run('main browser result missing', policy, new, expected=1, error='no browser result for base',
        suites={'RATCHET_SUITE_BASE_BROWSER': ''})
    run('main suite result about another commit', policy, new, expected=1, error='the parallel result for base is about',
        suites={'RATCHET_SUITE_BASE_PARALLEL': handed_over(policy, policy)['RATCHET_SUITE_BASE_PARALLEL']})
    run('main suite result without one of its files', policy, new, expected=1, error='missing: tests/b.test.ts',
        suites={'RATCHET_SUITE_BASE_PARALLEL': handed_over(new, new, ('a',))['RATCHET_SUITE_BASE_PARALLEL']})
    run('measured rows missing', policy, new, expected=1, error='The record of the measured rows is missing', record='')
    run('measured rows cut short', policy, new, expected=1, error='The record of the measured rows is cut short', record='{"version":1')
    for fault, error in (('git', 'git archive failed'), ('tar', 'extract base failed'), ('trusted-git', None), ('trusted-tar', None)):
        run(f'measuring with a {fault} failure', new, new, fault=fault, expected=1, error=error, measuring=True)
    run('git partial archive failure', old, old, fault='git', expected=1, error='git archive failed')
    run('tar partial extraction failure', old, old, fault='tar', expected=1, error='extract base failed')
    run('trusted guard refuses weakened floor', old, old, weakened=True, expected=1, error='row removed or loosened')
    run('steady git failure', new, new, fault='git', expected=1, error='git archive failed')
    run('steady tar failure', new, new, fault='tar', expected=1, error='extract base failed')
    run('trusted export failure', old, old, fault='trusted-git', expected=1)
    run('trusted extraction failure', old, old, fault='trusted-tar', expected=1)
