"""Execute the workflow's own shell: the judge and the suite runner are the base's archived files, never the PR's."""
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import textwrap

workflow = Path('.github/workflows/ci.yml').read_text()
# Candidate correctness is still required by the base-owned pass row. Avoid a
# third full-suite execution beside the two ratchet measurements.
assert '      - run: bun test\n' not in workflow


def shell(name):
    """The one step of that name, up to the next step."""
    assert workflow.count(f'      - name: {name}\n') == 1, name
    step = workflow.split(f'      - name: {name}\n', 1)[1].split('        run: |\n', 1)[1]
    return textwrap.dedent(step.split('\n      - ', 1)[0] + '\n')


ratchet = shell('Ratchet (trusted base versus this PR)')
measure = shell('Measure the ratchet rows (trusted base versus this PR)')
suite = shell("Run one phase of this tree's suite with the base's runner")

JUDGE = """import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
assert.match(fileURLToPath(import.meta.url), /\\/.local\\/trusted-[^/]+\\/ratchet\\/table.mjs$/);
assert.equal(readFileSync(fileURLToPath(import.meta.url), 'utf8'),
  execFileSync('git', ['show', `${process.env.RATCHET_BASE_REF}:ratchet/table.mjs`], { encoding: 'utf8' }));
assert.equal(process.argv[2], 'ratchet/rows.json');
const runner = process.env.RATCHET_SUITE_RUNNER;
assert.ok(runner.includes('/.local/trusted-') && runner.endsWith('/ratchet/ci-unit-suite.mjs'));
assert.match(readFileSync(runner, 'utf8'), /^\\/\\/ base suite runner$/m);
// An older runner starts the suites here. They must not see variables of results that nobody made: this PR's own
// tests start this PR's runner, which would then look for a result instead of running.
const handed = Object.keys(process.env).filter(name => /^RATCHET_SUITE_(BASE|CANDIDATE)_/.test(name)).sort();
const code = readFileSync(runner, 'utf8');
const phases = !code.includes('checkHandedOver') ? [] : code.includes('serial-rest') ? ['BROWSER', 'PARALLEL', 'SERIAL_REST'] : ['PARALLEL', 'SERIAL'];
assert.deepEqual(handed, ['BASE', 'CANDIDATE'].flatMap(side => phases.map(phase => `RATCHET_SUITE_${side}_${phase}`)));
// A runner with one serial phase gets the result of the machine that ran the whole group.
if (phases.includes('SERIAL')) for (const side of ['BASE', 'CANDIDATE'])
  assert.equal(process.env[`RATCHET_SUITE_${side}_SERIAL`], `${side} from SERIAL_REST`);
// The same goes for the measured rows: only a judge that knows them sees their variable, even when it is empty.
const mark = ['RATCHET', 'ROWS', 'RECORD'].join('_');
assert.equal(mark in process.env, readFileSync(fileURLToPath(import.meta.url), 'utf8').includes(mark));
console.log('ARCHIVED_BASE_REF_JUDGE');
process.exit(23);
"""
MARK = '// takes RATCHET_ROWS_RECORD\n'
# It stands in for the base's judge when it only measures, and answers as FAKE says.
MEASURER = MARK + """import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
assert.match(fileURLToPath(import.meta.url), /\\/.local\\/trusted-[^/]+\\/ratchet\\/table.mjs$/);
const [mode, target, rows] = process.argv.slice(2);
assert.deepEqual([mode, rows], ['measure', 'ratchet/rows.json']);
assert.ok(target.includes('/.local/trusted-'));
if (process.env.FAKE !== 'no-record') writeFileSync(target, `{"by":"the base's judge"}`);
if (process.env.FAKE === 'red') process.exit(9);
"""
OLDER_RUNNER = """// base suite runner
if (process.argv[2]) throw Error('an older runner knows no modes');
"""
# It stands in for the base's runner, and answers as FAKE says. This one knows the two halves of the serial group.
RUNNER = """// base suite runner
// phases: parallel, browser, serial-rest
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
function checkHandedOver() { console.log('ARCHIVED_BASE_REF_CHECK'); }
assert.match(fileURLToPath(import.meta.url), /\\/.local\\/trusted-[^/]+\\/ratchet\\/ci-unit-suite.mjs$/);
const [mode, target] = process.argv.slice(2);
if (mode === 'check') checkHandedOver();
else {
  assert.equal(mode, process.env.EXPECTED_MODE);
  assert.ok(target.includes('/.local/trusted-'));
  if (process.env.FAKE !== 'no-record') writeFileSync(target, `{"by":"the base's runner"}`);
}
if (process.env.FAKE) process.exit(9);
"""
# The runner from before the second serial machine: `serial` is the whole group.
ONE_SERIAL_RUNNER = RUNNER.replace('// phases: parallel, browser, serial-rest\n', '')
assert ONE_SERIAL_RUNNER != RUNNER


def scenario(runner, script, table=JUDGE, **env):
    """Run one workflow step in a repository whose base has `runner` and `table` and whose working tree is hostile."""
    with TemporaryDirectory(prefix='trusted-workflow-') as tmp:
        root = Path(tmp)

        def git(*args):
            return subprocess.check_output(['git', *args], cwd=root, text=True).strip()

        git('init', '-q', '--template=')
        files = {
            'ratchet/table.mjs': table,
            'ratchet/guard.mjs': '// repaired supported base\n',
            'ratchet/ci-unit-suite.mjs': runner,
            'ratchet/rows.json': '{}\n',
            'scripts/bench-redact.ts': '// archive closure fixture\n',
            'src/lib/local-clickhouse.ts': '// archive closure fixture\n',
            'src/lib/clickhouse.ts': '// archive closure fixture\n',
            'src/lib/redact.ts': '// archive closure fixture\n',
            'src/lib/egress.ts': '// archive closure fixture\n',
            'tests/fixtures/control': 'archive fixture\n',
        }
        for path, value in files.items():
            target = root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(value)
        git('add', '.')
        git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid',
            'commit', '-qm', 'trusted workflow fixture')
        base = git('rev-parse', 'HEAD')
        # The word that marks a judge with measured rows must not be believed from the PR's copy.
        (root / 'ratchet/table.mjs').write_text("throw Error('CANDIDATE_JUDGE_EXECUTED RATCHET_ROWS_RECORD');\n")
        (root / 'scripts/repair-ratchet-context.py').write_text("raise RuntimeError('CANDIDATE_BRIDGE_EXECUTED')\n")
        (root / 'hashlib.py').write_text("raise RuntimeError('CANDIDATE_HASHLIB_EXECUTED')\n")
        # The word that marks a runner with phases must not be believed from the PR's copy either.
        (root / 'ratchet/ci-unit-suite.mjs').write_text("throw Error('CANDIDATE_SUITE_RUNNER_EXECUTED checkHandedOver serial-rest');\n")
        output = root / 'github-output'
        output.write_text('')
        result = subprocess.run(['bash', '-c', script], cwd=root, capture_output=True, text=True,
                                env={**os.environ, 'RATCHET_BASE_REF': base, 'RATCHET_MEASURE_REF': base,
                                     'GITHUB_OUTPUT': str(output), **env})
        assert 'CANDIDATE_' not in result.stderr, result.stderr
        return result, output.read_text()


def judged(expected, code, runner, **env):
    # GitHub sets all seven always; they are empty when the jobs of an older base had nothing to do.
    results = {f'RATCHET_SUITE_{side}_{phase}': f'{side} from {phase}' for side in ('BASE', 'CANDIDATE') for phase in ('PARALLEL', 'BROWSER', 'SERIAL_REST')}
    results['RATCHET_ROWS_RECORD'] = ''
    result, _ = scenario(runner, ratchet, **results, **env)
    assert result.returncode == code, (result.returncode, result.stdout, result.stderr)
    assert result.stdout.split() == expected, result.stdout


judged(['ARCHIVED_BASE_REF_JUDGE'], 23, OLDER_RUNNER)
judged(['ARCHIVED_BASE_REF_CHECK', 'ARCHIVED_BASE_REF_JUDGE'], 23, RUNNER)
judged(['ARCHIVED_BASE_REF_CHECK', 'ARCHIVED_BASE_REF_JUDGE'], 23, ONE_SERIAL_RUNNER)
# A result that does not check out ends the job before the judge can take it for a red main.
judged(['ARCHIVED_BASE_REF_CHECK'], 9, RUNNER, FAKE='refused')
judged([], 1, RUNNER, RATCHET_MEASURE_REF='')
# A judge that takes the measured rows gets the variable even when it is empty, and refuses that itself.
judged(['ARCHIVED_BASE_REF_CHECK', 'ARCHIVED_BASE_REF_JUDGE'], 23, RUNNER, table=MARK + JUDGE)

for table, base, fake, code, output in (
    (MEASURER, {}, '', 0, """record={"by":"the base's judge"}\n"""),
    # Measuring that ends early hands nothing over, and its job is red.
    (MEASURER, {}, 'red', 9, ''),
    (MEASURER, {}, 'no-record', 1, ''),
    (MEASURER, {'RATCHET_BASE_REF': ''}, '', 1, ''),
    # An older judge knows no `measure`; it must not be started here.
    (JUDGE, {}, '', 0, ''),
):
    result, written = scenario(RUNNER, measure, table=table, FAKE=fake, **base)
    assert (result.returncode, written) == (code, output), (fake, base, result.returncode, written, result.stderr)
    assert ('older judge' in result.stdout) == (table == JUDGE), result.stdout

RECORD = """record={"by":"the base's runner"}\n"""
for side, phase, fake, code, output in (
    ('base', 'parallel', '', 0, RECORD),
    ('candidate', 'serial-rest', '', 0, RECORD),
    ('base', 'serial-rest', 'red', 0, RECORD),
    ('base', 'browser', 'red', 0, RECORD),
    ('candidate', 'browser', 'red', 9, RECORD),
    ('candidate', 'browser', 'no-record', 1, ''),
    ('candidate', 'parallel', 'red', 9, RECORD),
    # No result at all is a broken job on either side, not a red suite.
    ('base', 'parallel', 'no-record', 1, ''),
    ('candidate', 'parallel', 'no-record', 1, ''),
):
    result, written = scenario(RUNNER, suite, SIDE=side, PHASE=phase, EXPECTED_MODE=phase, FAKE=fake)
    assert (result.returncode, written) == (code, output), (side, phase, fake, result.returncode, written, result.stderr)
# A base from before the second serial machine: one machine runs the whole group, the other says that it has nothing to do.
for phase, mode, fake, code, output in (
    ('parallel', 'parallel', '', 0, RECORD),
    ('serial-rest', 'serial', '', 0, RECORD),
    ('serial-rest', 'serial', 'red', 9, RECORD),
    ('browser', 'none', '', 0, ''),
):
    result, written = scenario(ONE_SERIAL_RUNNER, suite, SIDE='candidate', PHASE=phase, EXPECTED_MODE=mode, FAKE=fake)
    assert (result.returncode, written) == (code, output), (phase, fake, result.returncode, written, result.stderr)
    assert ('one serial phase' in result.stdout) == (phase == 'browser'), result.stdout
for phase in ('parallel', 'browser', 'serial-rest'):
    result, written = scenario(OLDER_RUNNER, suite, SIDE='base', PHASE=phase)
    assert (result.returncode, written) == (0, ''), (phase, result.returncode, written, result.stderr)

print('trusted workflow: archived judge and suite runner selected in every job; candidate judge/bridge/modules/runner ignored; '
      'judge exit propagated; refused results stop before the judge; a phase or a measuring without a result is red')
