import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const chrome = [process.env.CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  Bun.which('google-chrome'), Bun.which('google-chrome-stable'), Bun.which('chromium'), Bun.which('chromium-browser')]
  .find((path): path is string => !!path && existsSync(path));

test.skipIf(!chrome)('render harness owns Chrome scratch through process exit', () => {
  const parent = process.env.CI && process.platform === 'linux' ? '/tmp' : resolve('docs.local/temp-cleanup');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'rc-')), scratch = join(root, 't');
  mkdirSync(scratch);
  try {
    // Model the observed Linux Chrome leftover while still launching real Chrome and running every render.
    const wrapper = join(root, 'chrome');
    const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
    writeFileSync(wrapper, '#!/bin/sh\nmkdir "$TMPDIR/chrome-leftover"\nexec ' + quote(chrome!) + ' "$@"\n', { mode: 0o700 });
    const child = Bun.spawnSync([process.execPath, 'test', 'tests/dashboard/tools-render.test.ts'], {
      env: { ...process.env, CHROME_BIN: wrapper, TMPDIR: scratch, TMP: scratch, TEMP: scratch },
      stdout: 'pipe', stderr: 'pipe', timeout: 120000,
    });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    // Usage limits at 3 widths x 2 fonts + Agents/Spend pages at 2 widths + the navigation run + the harness's old-anchor
    // check + Routing at 2 widths + the Routing read-only run + the other-models spill at 2 widths + the Fable spill
    // + the R-246 carry-overs run + the 24-hour pinned-clock Routing sweep (V10 dropped the pinned-main write check)
    // + R-255: the Opus-only spill at 2 widths, the unconfirmed OFF, and the failed accounts read at 2 widths
    // + the model-family stack run (V11) + V13's lane family colours: normal and the other-models spill at 2 widths, an unknown model, and OFF
    // + R-258: a long unknown id at 2 widths, the lookalike ids, and two unknown ids with the hub off
    // + V14's fresh two-pool and stale Antigravity cards at desktop and phone widths
    // + R-259's legacy and partially stale Antigravity cards
    // + V15's current and reset/aged hand readings, with live precedence in the fresh fixture
    // + Dashboard v3 A's agy panel card (fresh and older) at desktop and phone widths
    // + R-265's two span races (Routing's failed read after a later pick, Agents' refresh-failed read before one)
    // + Antigravity's disabled and unreported five-hour limits at desktop and phone widths
    // + Top threads' held read, obsolete response and previous-span recovery
    // + Fable split confirmation and real handler writes at 2 widths + the Routing off-gap render at 2 widths
    // + cut B's Usage limits states (a window past its reset, a reading not current) at 2 widths, as cards since cut D
    // + cut B's vendor tiles drawn at the page's display time, not Claude's as_of, at 2 widths
    // + Usage limits' gap disclosure keeping focus and its open state across refresh
    // + cut D: Claude's keyboard account switch at 2 widths, the abstaining usual week, the one loader with a late reply,
    //   the forecast view switch, and search/sort/collapse on the cards
    // + cut E: keyboard reveal and forced late-reply races at 2 widths
    // + DB1: the shared title row and span picker at 2 widths, the held-read segment mark with ?threads=, and the
    //   Agents and Tokens per hour chart grammar at 2 widths
    // + DB1 repair: Spend's chart grammar, coverage cues and keyboard reading at 2 widths
    // + U2 #300 repair: pool basis, Fable, compact Antigravity, Codex and a clipped monthly line, both widths in one test
    // + U2 #300 round 2: failed forecast history vs an older server on Antigravity, Codex and Grok Build, both widths
    // + #300 lead verification: Grok Build's rebind between two 30-day allowances at 2 widths
    // + U2 meters: a missing agy window filled from the transfer, at 2 widths
    // + U2 pooled Fable: Both accounts' Fable tile in six states (both, one or both unread, zero + reset, stale + held, disabled) at 2 widths
    // + Spend-owner-segments: every coloured part read at once (pointer, tap, keyboard, legend, project bars) at 2 widths
    // + #304 R1: readouts inside the viewport at its edges, and a tapped project part kept through focus, at 2 widths
    // + #304 R2: a readout too tall for its room pinned, scrollable and readable by pointer, keyboard and touch, at 2 widths
    // + U2 forecast controls: no lookback in the usual week, real 1 h to 7 d reads in the address, at 2 widths
    // + Grok allowance breakdown at desktop and phone widths
    // + a held account's line from its reading to Now at 2 widths
    // + Usage limits' controls on one row where they fit, wrapping by group, at 3 widths
    // + fill-first spillover: pool/idle account, Recent pace/Usual week, at 2 widths
    // + r8 meter review: measured-zero binding and all-expired copy at 2 widths
    expect(child.stderr.toString()).toMatch(/\b122 pass\b/);
    expect(readdirSync(scratch)).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 130000);
