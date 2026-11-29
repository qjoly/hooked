/*
 * Feature flags (src/lib/featureFlags.js) and the API gate of modules behind one
 * (src/lib/server/modules.js: gated, gatedFlag).
 */
import { describe, it, expect } from 'vitest';
import { flagOn } from '../src/lib/featureFlags.js';
import { gated, gatedFlag, moduleClosedReason } from '../src/lib/server/modules.js';
import { SETTINGS_DEFAULTS, sanitizeSettings } from '../server/settings.js';
import { MODULES } from '../modules/index.js';

const flagged = MODULES.find((m) => m.flag);
const plain = MODULES.find((m) => !m.flag);
const event = {};

describe('feature flags', () => {
  it('a flag is on only when the settings say exactly true', () => {
    expect(flagOn({ featureFlags: { multiMachine: true } }, 'multiMachine')).toBe(true);
    expect(flagOn({ featureFlags: { multiMachine: 'yes' } }, 'multiMachine')).toBe(false);
    expect(flagOn({}, 'multiMachine')).toBe(false);
    expect(flagOn(null, 'multiMachine')).toBe(false);
    expect(flagOn({ featureFlags: { x: true } }, '')).toBe(false);
  });

  it('the multi-machine flags exist and are off by default', () => {
    for (const f of ['multiMachine', 'multiMachineDrive', 'cheWorkspaces', 'accessControl']) {
      expect(SETTINGS_DEFAULTS.featureFlags[f]).toBe(false);
      expect(sanitizeSettings({}).featureFlags[f]).toBe(false);
      expect(sanitizeSettings({ featureFlags: { [f]: true } }).featureFlags[f]).toBe(true);
    }
  });
});

describe('module API gate', () => {
  it('says why a flagged module is closed: its switch, then its flag, then a route flag', () => {
    const { id, flag } = flagged;
    expect(moduleClosedReason(id, null, {})).toMatch(new RegExp(`needs the ${flag} feature flag`));
    expect(moduleClosedReason(id, null, { modules: { [id]: false }, featureFlags: { [flag]: true } })).toMatch(/module is off/);
    expect(moduleClosedReason(id, null, { featureFlags: { [flag]: true } })).toBeNull();
    expect(moduleClosedReason(id, 'multiMachineDrive', { featureFlags: { [flag]: true } })).toMatch(/multiMachineDrive/);
    expect(moduleClosedReason(id, 'multiMachineDrive', { featureFlags: { [flag]: true, multiMachineDrive: true } })).toBeNull();
    expect(moduleClosedReason(plain.id, null, {})).toBeNull();
    expect(moduleClosedReason('nope', null, {})).toMatch(/module is off/);
  });

  it('gated / gatedFlag answer 404 while closed (the fixture settings have no flag on)', async () => {
    let r = await gated(flagged.id, () => new Response('ok'))(event);
    expect(r.status).toBe(404);
    expect((await r.json()).error).toMatch(/feature flag/);
    r = await gatedFlag(plain.id, 'multiMachineDrive', () => new Response('ok'))(event);
    expect(r.status).toBe(404);
    r = await gated(plain.id, () => new Response('ok'))(event);
    expect(await r.text()).toBe('ok');
  });
});
