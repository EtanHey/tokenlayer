import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { expandHome, loadEnvFiles } from '../../src/lib/env';
import { lockShipState } from '../../src/lib/state-lock';
import { generationJournal } from '../../src/ship/state';
import { bootstrap, inspectService, ServiceInspectionError } from './launchd';

const label = 'com.tokenlayer.ship';
const domain = `gui/${process.getuid!()}`;
const service = domain + '/' + label;
const plist = join(homedir(), 'Library/LaunchAgents', label + '.plist');
const config = join(homedir(), '.config/tokenlayer');
const ctl = (...args: string[]) => spawnSync('launchctl', args, { stdio: 'ignore' }).status;

// Use the job's environment, not the operator's shell. Never print plist or env contents.
function statePath(file: string) {
  const result = spawnSync('plutil', ['-extract', 'EnvironmentVariables', 'json', '-o', '-', file], { encoding: 'utf8' });
  if (result.status !== 0) throw Error(`cannot read ship environment from ${file}`);
  const vars = JSON.parse(result.stdout);
  const files = (vars.TOKENLAYER_ENV_FILES ?? '~/.config/tokenlayer/ship.env:~/.config/tokenlayer/clickhouse.env').split(':');
  if (files.some((p: string) => p && !isAbsolute(expandHome(p)))) throw Error('relative ship env path, fold manually');
  const env = loadEnvFiles(files, vars);
  const path = expandHome(env.TOKENLAYER_SHIP_STATE ?? join(config, 'ship-state.json'));
  if (!isAbsolute(path)) throw Error('relative ship state path, fold manually');
  return path;
}

function inspectionAdvice(afterBootout: boolean) {
  const warning = afterBootout ? ` ${label} may be stopped.` : '';
  return `Cannot inspect ${label}.${warning} Check launchd. Rerun the same rollback command.`;
}

async function inspectShip(afterBootout: boolean) {
  try { return await inspectService(label); }
  catch (cause) {
    if (cause instanceof ServiceInspectionError) throw Error(inspectionAdvice(afterBootout));
    throw cause;
  }
}

/** A KeepAlive job could respawn on the old pin at any moment after the flip.
 * Remove it first. On any failure leave it stopped and propagate the error. */
export async function rollbackShip(change: () => void, restart: boolean, backup?: string) {
  const paths = new Set([join(config, 'ship-state.json'), join(config, 'backfill-state.json')]);
  if (existsSync(plist)) paths.add(statePath(plist));
  if (backup) paths.add(statePath(backup));
  const loaded = await inspectShip(false);
  if (loaded) {
    if (!existsSync(plist) || ctl('bootout', service) !== 0) throw Error(`cannot boot out ${label}`);
    for (let n = 0; await inspectShip(true); n++) {
      if (n === 40) throw Error(`cannot confirm ${label} stopped`);
      await Bun.sleep(250);
    }
  }
  const unlocks: (() => void)[] = [];
  try {
    for (const path of paths) {
      // Even a writer without a first checkpoint may still be exiting.
      unlocks.push(lockShipState(label, path, 'Retry rollback after the writer exits.'));
      generationJournal(path + '.generations').fold();
    }
    change();
  } finally {
    for (const unlock of unlocks) unlock();
  }
  if (!loaded && !restart) return 'stopped';
  try { await bootstrap(label, plist, true); }
  catch (cause) {
    if (cause instanceof ServiceInspectionError) throw Error(`rollback applied. ${inspectionAdvice(true)}`);
    throw Error(`rollback applied but bootstrap of ${label} failed`, { cause });
  }
  return 'loaded';
}

export function restoreShip(backup: string) {
  return rollbackShip(() => {
    if (spawnSync('cp', ['-p', backup, plist]).status !== 0) throw Error('could not restore ship plist');
  }, true, backup);
}
