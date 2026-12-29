import { expect, test } from 'bun:test';
import { migrate } from '../../src/fable/baseline';
import { executeDrain, RELOAD_INTERVAL_MS, releaseBindings } from '../../src/fable/drain';
import { fakeHub, models, state } from './fixtures';

function setup() {
  const s = state(), hub = fakeHub();
  s.mode = 'partition';
  s.drainTop = 'a';
  hub.obs[0].priority = 100;
  hub.obs[1].priority = 50;
  let attempts = 0;
  const api = { ...hub, reloadBindings: async () => { attempts++; } };
  function first(id: string) {
    const now = Math.floor(Date.now() / 1000);
    for (const c of hub.obs) {
      c.quota!.signals!['Anthropic-Ratelimit-Unified-7d-Reset'] = String(now + (c.id === id ? 3600 : 7200));
    }
  }
  return { s, hub, api, first, reloads: () => attempts };
}

const weekly = 'Anthropic-Ratelimit-Unified-7d-';
for (const used of [0.99, 1, 1.01]) {
  test(`weekly warning at ${used} on the final coverage read`, async () => {
    const { s, hub, api, first, reloads } = setup();
    first('a');
    hub.obs[0].cooldowns = [{ scope: 'credential', remaining_seconds: 60 }];
    let reads = 0;
    await executeDrain(s, { ...api, observations: async () => {
      const obs = await hub.observations();
      if (++reads === 3) {
        expect(obs[1].priority).toBe(100);
        const signals = obs[1].quota!.signals!;
        signals[weekly + 'Status'] = 'allowed_warning';
        signals[weekly + 'Utilization'] = String(used);
      }
      return obs;
    } }, () => {});
    expect(reads).toBe(3);
    expect(reloads()).toBe(used < 1 ? 1 : 0);
    if (used >= 1) expect(s.reload).toMatchObject({ from: 'a', to: 'b' });
  });
}

test('a quota block on the final coverage read defers the reload until it clears', async () => {
  const { s, hub, api, first, reloads } = setup();
  first('a');
  hub.obs[0].cooldowns = [{ scope: 'credential', remaining_seconds: 60 }];
  const peer = hub.obs[1];
  peer.quota!.signals![weekly + 'Status'] = 'allowed_warning';
  peer.quota!.signals![weekly + 'Utilization'] = '0.99';
  let reads = 0;
  await executeDrain(s, { ...api, observations: async () => {
    if (++reads === 3) peer.quota_blocked = true;
    return hub.observations();
  } }, () => {});
  expect(reads).toBe(3);
  expect(peer.priority).toBe(100);
  expect(reloads()).toBe(0);
  expect(s.reload).toEqual({ from: 'a', to: 'b', retryAt: 0, failures: 0 });
  expect(s.lastReloadAttemptAt).toBeUndefined();

  peer.quota_blocked = false;
  await releaseBindings(s, api, () => {});
  expect(reloads()).toBe(1);
  expect(s.reload).toBeUndefined();
});

test('both weekly warnings at full usage defer one reload until reset', async () => {
  const { s, hub, api, first, reloads } = setup();
  first('a');
  s.drainTop = 'b';
  hub.obs[0].priority = 50;
  hub.obs[1].priority = 100;
  for (const c of hub.obs) {
    c.quota!.signals![weekly + 'Status'] = 'allowed_warning';
    c.quota!.signals![weekly + 'Utilization'] = '1';
  }
  await executeDrain(s, api, () => {});
  expect(reloads()).toBe(0);
  expect(s.reload).toMatchObject({ from: 'b', to: 'a' });
  expect(s.lastReloadAttemptAt).toBeUndefined();
  const q = hub.obs[0].quota!;
  const reset = Number(q.signals![weekly + 'Reset']) * 1000;
  q.observed_at = new Date(reset).toISOString();
  q.signals![weekly + 'Reset'] = String(reset / 1000 + 7 * 86400);
  q.signals![weekly + 'Utilization'] = '0';
  q.signals![weekly + 'Status'] = 'allowed';
  await releaseBindings(s, api, () => {}, reset);
  expect(s.reload).toBeUndefined();
  await releaseBindings(s, api, () => {}, reset + RELOAD_INTERVAL_MS);
  expect(reloads()).toBe(1);
});

test('weekly warning keeps A until rejection journals the switch to B before PATCH', async () => {
  const { s, hub, api, first } = setup();
  first('a');
  const signals = hub.obs[0].quota!.signals!;
  signals['Anthropic-Ratelimit-Unified-7d-Utilization'] = '0.96';
  signals['Anthropic-Ratelimit-Unified-7d-Status'] = 'allowed_warning';
  await executeDrain(s, api, current => { expect(current.reload).toBeUndefined(); });
  expect(hub.calls).toHaveLength(0);
  signals['Anthropic-Ratelimit-Unified-7d-Status'] = 'rejected';
  let journal: typeof s.reload;
  await executeDrain(s, { ...api, patch: async (id, fields) => {
    expect(journal).toEqual({ from: 'a', to: 'b', retryAt: 0, failures: 0 });
    await hub.patch(id, fields);
  } }, current => { journal = current.reload; });
  expect(hub.obs[1].priority).toBe(100);
  expect(s.drainTop).toBe('b');
});

test('reset-first A to B persists the release before PATCH and retries after failed readback', async () => {
  const { s, hub, api, first, reloads } = setup();
  first('b');
  let saved = structuredClone(s);
  await expect(executeDrain(s, {
    ...api,
    patch: async (id, fields) => {
      expect(saved.reload).toEqual({ from: 'a', to: 'b', retryAt: 0, failures: 0 });
      await hub.patch(id, fields);
    },
    catalog: async id => {
      if (hub.calls.length) throw Error('readback failed');
      return hub.catalog(id);
    },
  }, current => { saved = structuredClone(current); })).rejects.toThrow('readback failed');
  expect(hub.calls).toHaveLength(2);
  expect(saved.reload?.from).toBe('a');
  expect(reloads()).toBe(0);

  const restarted = await migrate(saved, hub);
  await executeDrain(restarted, api, () => {});
  expect(restarted.drainTop).toBe('b');
  expect(restarted.reload).toBeUndefined();
  expect(reloads()).toBe(1);
  expect(hub.calls).toHaveLength(2);
});

test('a second reset-first flip waits for the five-minute gate', async () => {
  const { s, hub, api, first, reloads } = setup();
  first('b');
  await executeDrain(s, api, () => {});
  expect(reloads()).toBe(1);
  first('a');
  await executeDrain(s, api, () => {});
  expect(s.reload).toMatchObject({ from: 'b', to: 'a' });
  const due = s.lastReloadAttemptAt! + RELOAD_INTERVAL_MS;
  for (const c of hub.obs) c.quota!.observed_at = new Date(due - 1).toISOString();
  await releaseBindings(s, api, () => {}, due - 1);
  expect(reloads()).toBe(1);
  await releaseBindings(s, api, () => {}, due);
  expect(reloads()).toBe(2);
  expect(s.lastReloadAttemptAt).toBe(due);
  expect(s.reload).toBeUndefined();
});

test('a gated A to B to A releases bindings acquired on B even if B is now unavailable', async () => {
  const { s, hub, api, first, reloads } = setup();
  s.lastReloadAttemptAt = Date.now();
  const due = s.lastReloadAttemptAt + RELOAD_INTERVAL_MS;
  first('b');
  await executeDrain(s, api, () => {});
  expect(s.drainTop).toBe('b');
  expect(s.reload).toMatchObject({ from: 'a', to: 'b' });

  hub.obs[1].status = 'error';
  await executeDrain(s, api, () => {});
  expect(s.drainTop).toBe('a');
  const restarted = await migrate(structuredClone(s), hub);
  hub.obs[0].quota!.observed_at = new Date(due - 1).toISOString();
  await releaseBindings(restarted, api, () => {}, due - 1);
  expect(reloads()).toBe(0);
  let journal: typeof s.reload;
  await releaseBindings(restarted, api, current => {
    if (current.reload) journal = structuredClone(current.reload);
  }, due);
  expect(reloads()).toBe(1);
  expect(journal).toMatchObject({ from: 'b', to: 'a' });
  expect(restarted.reload).toBeUndefined();
});

test('a pending Fable exclusion follows the restored full catalog and current top on retry', async () => {
  const { s, hub, api, first, reloads } = setup();
  first('b');
  await executeDrain(s, api, () => {});
  const signals = hub.obs[1].quota!.signals!;
  signals['Anthropic-Ratelimit-Unified-7d_oi-Status'] = 'rejected';
  await executeDrain(s, api, () => {});
  expect(hub.rules.b).toEqual([models[0]]);
  expect(s.reload).toMatchObject({ from: 'b', to: 'a' });
  // Only A can take Fable. B's weekly allowance cannot authorize the release.
  hub.obs[0].quota!.observed_at = new Date(Date.now() - RELOAD_INTERVAL_MS - 1).toISOString();
  s.lastReloadAttemptAt = Date.now() - RELOAD_INTERVAL_MS;
  await executeDrain(s, api, () => {});
  expect(reloads()).toBe(1);

  signals['Anthropic-Ratelimit-Unified-7d_oi-Status'] = 'allowed';
  hub.obs[0].status = 'error';
  await executeDrain(s, { ...api, reloadBindings: async () => { throw Error('retry'); } }, () => {});
  expect(hub.rules.b).toEqual([]);
  expect(s.drainTop).toBe('b');
  const failed = s.lastReloadAttemptAt!;
  expect(s.reload).toEqual({ from: 'a', to: 'b', failures: 1, retryAt: failed + 1000 });
  await releaseBindings(s, api, () => {}, failed + 1000);
  expect(reloads()).toBe(1);
  hub.obs[1].quota!.observed_at = new Date(failed + RELOAD_INTERVAL_MS).toISOString();
  await releaseBindings(s, api, () => {}, failed + RELOAD_INTERVAL_MS);
  expect(reloads()).toBe(2);
});

test('a catalog shrink after a failed top switch retains the retry history before PATCH', async () => {
  const { s, hub, api, first } = setup();
  first('b');
  await executeDrain(s, { ...api, reloadBindings: async () => { throw Error('retry'); } }, () => {});
  const retryAt = s.lastReloadAttemptAt! + 1000;
  expect(s.reload).toEqual({ from: 'a', to: 'b', failures: 1, retryAt });
  hub.obs[1].cooldowns = [{ scope: 'model', model_key: models[0], remaining_seconds: 60 }];
  let journal: typeof s.reload;
  await executeDrain(s, { ...api, patch: async (id, fields) => {
    expect(journal).toEqual({ from: 'b', to: 'a', failures: 1, retryAt });
    await hub.patch(id, fields);
  } }, current => { journal = structuredClone(current.reload); });
  expect(hub.rules.b).toEqual([models[0]]);
});

test('the firing tick checks the newly applied top even if the old target still covers', async () => {
  const { s, hub, api, first, reloads } = setup();
  s.lastReloadAttemptAt = Date.now();
  first('b');
  await executeDrain(s, api, () => {});
  first('a');
  hub.obs[0].quota!.observed_at = new Date(Date.now() - RELOAD_INTERVAL_MS - 1).toISOString();
  s.lastReloadAttemptAt -= RELOAD_INTERVAL_MS;
  await executeDrain(s, api, () => {});
  expect(s.drainTop).toBe('a');
  expect(reloads()).toBe(0);
  hub.obs[0].quota!.observed_at = new Date().toISOString();
  await executeDrain(s, api, () => {});
  expect(reloads()).toBe(1);
});

for (const split of ['reset-first', 'fable-on-a'] as const) {
  test(`${split} with unchanged top and catalogs never journals a release`, async () => {
    const { s, hub, api, first, reloads } = setup();
    s.fableSplit = split;
    first('a');
    if (split === 'fable-on-a') {
      hub.rules.a = models.slice(1);
      first('b');
    }
    await executeDrain(s, api, current => { expect(current.reload).toBeUndefined(); });
    expect(s.drainTop).toBe('a');
    expect(hub.calls).toHaveLength(0);
    expect(reloads()).toBe(0);
  });
}

test('fable-on-a keeps the release available for recovery after a cap', async () => {
  const { s, hub, api, first, reloads } = setup();
  s.fableSplit = 'fable-on-a';
  hub.rules.a = models.slice(1);
  first('b');
  const signals = hub.obs[0].quota!.signals!;
  signals['Anthropic-Ratelimit-Unified-7d_oi-Utilization'] = '1';
  await executeDrain(s, api, current => { expect(current.reload).toBeUndefined(); });
  expect(s.drainTop).toBe('b');
  signals['Anthropic-Ratelimit-Unified-7d_oi-Utilization'] = '0.2';
  await executeDrain(s, api, () => {});
  expect(s.drainTop).toBe('a');
  expect(reloads()).toBe(1);
  expect(s.reload).toBeUndefined();
});

test('a flip back to B renews the Fable exclusion and waits for fresh coverage on A', async () => {
  const { s, hub, api, first, reloads } = setup();
  first('b');
  hub.obs[1].quota!.signals!['Anthropic-Ratelimit-Unified-7d_oi-Status'] = 'rejected';
  await executeDrain(s, api, () => {});
  expect(reloads()).toBe(1);
  first('a');
  await executeDrain(s, api, () => {});
  expect(s.reload).toMatchObject({ from: 'b', to: 'a' });

  expect(s.drainTop).toBe('a');
  expect(hub.rules.b).toEqual([]);
  first('b');
  hub.obs[0].quota!.observed_at = new Date(Date.now() - RELOAD_INTERVAL_MS - 1).toISOString();
  s.lastReloadAttemptAt = Date.now() - RELOAD_INTERVAL_MS;
  await executeDrain(s, api, () => {});
  expect(s.drainTop).toBe('b');
  expect(hub.rules.b).toEqual([models[0]]);
  expect(s.reload).toMatchObject({ from: 'b', to: 'a' });
  expect(reloads()).toBe(1);
  hub.obs[0].quota!.observed_at = new Date().toISOString();
  await executeDrain(s, api, () => {});
  expect(reloads()).toBe(2);
  expect(s.reload).toBeUndefined();
});

test('a reset change after readback does not redirect release to an unapplied top', async () => {
  const { s, hub, api, first, reloads } = setup();
  first('b');
  let journal: typeof s.reload;
  await executeDrain(s, { ...api, catalog: async id => {
    const catalog = await hub.catalog(id);
    if (hub.calls.length) first('a');
    return catalog;
  } }, current => {
    if (current.lastReloadAttemptAt && current.reload) journal = structuredClone(current.reload);
  });
  expect(s.drainTop).toBe('b');
  expect(journal).toMatchObject({ from: 'a', to: 'b' });
  expect(reloads()).toBe(1);
});

test('standalone release preserves the journal when the partition plan is unknown', async () => {
  const { s, api, reloads } = setup();
  s.fableAccount = 'missing';
  const pending = { from: 'a', to: 'b', retryAt: 0, failures: 0 };
  s.reload = { ...pending };
  await releaseBindings(s, api, () => {});
  expect(reloads()).toBe(0);
  expect(s.lastReloadAttemptAt).toBeUndefined();
  expect(s.reload).toEqual(pending);
});
