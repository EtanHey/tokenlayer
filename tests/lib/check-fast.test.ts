import { expect, test } from 'bun:test';
import { checkFast } from '../../scripts/check-fast';
import { digest } from '../../scripts/session-date-audit';

const check = (text: string, path = 'src/example.ts') => checkFast([{ path, text }], [], []);

test('a date requires an exact pin with a reason', () => {
  const file = { path: 'tests/example.ts', text: ['2026', '01', '02'].join('-') };
  const pin = { path: file.path, sha256: digest(file.text), classification: 'fixture', reason: 'parser input' };
  expect(checkFast([file], [], [])[0]).toContain('tests/example.ts:1:');
  expect(checkFast([file], [pin], [])).toEqual([]);
  expect(checkFast([file], [{ ...pin, reason: '' }], [])).toHaveLength(1);
});

for (const [rule, source] of [
  ['read-failure', 'try { return JSON.parse(readFileSync(path)); } catch { return {}; }'],
  ['read-failure', 'Bun.file(join(dir, file)).text().catch(() => null)'],
  ['read-failure', 'fs.readFile(path).catch(error => "")'],
  ['bun-by-name', 'Bun.spawnSync(["bun", "test"])'],
  ['bun-by-name', "execFile('bun', args)"],
]) {
  test(source, () => {
    expect(check('\n' + source)[0]).toContain('src/example.ts:2:');
    expect(check(source + ' // ' + rule + ':   ')).toHaveLength(1);
    expect(check(source + ' // ' + rule + ': deliberate fixture')).toEqual([]);
  });
}

test('file handling, HTTP bodies and scope', () => {
  expect(check(`
    response.json().catch(() => null);
    try { statSync(path); } catch (e) { if (e.code !== "ENOENT") throw e; }
    readFile(path).catch(e => e.code === "ENOENT" ? "" : null);
    Bun.spawn([process.execPath]);
  `)).toEqual([]);
  expect(check('try { readFileSync(path) } catch {}', 'tests/a.ts')).toEqual([]);
  expect(check("spawn(\n'bun')", 'ratchet/a.mjs')).toHaveLength(1);
});

test('a dashboard exception must match exactly one swallowed read', () => {
  const path = 'src/dashboard/example.ts';
  const text = 'try { statSync(path) } catch {}';
  const scan = (text: string) => checkFast([{ path, text }], [], [{ path, read: 'statSync(path)', reason: 'cache probe' }]);
  expect(scan(text)).toEqual([]);
  expect(scan('')).toHaveLength(1);
  expect(scan(text + text)).toHaveLength(1);
});

test('only real error handling and reason comments count', () => {
  expect(check('try { readFileSync(p) } catch { /* ENOENT */ return null }')).toHaveLength(1);
  expect(check('readFile(p).catch(() => "throw")')).toHaveLength(1);
  expect(check('spawn("bun", ["// bun-by-name: fixture"])')).toHaveLength(1);
  expect(check('try { statSync(p); readFileSync(p) } catch {}')).toHaveLength(1);
  expect(check('try { readFileSync(p) } catch (e) { throw e }')).toEqual([]);
});
