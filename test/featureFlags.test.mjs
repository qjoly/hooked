/*
 * Feature flags (src/lib/featureFlags.js) and the multi-machine settings: the core's flags, and the
 * old `multiMachine` flag carried over to the hub and node extensions' switches.
 */
import { describe, it, expect } from 'vitest';
import { flagOn } from '../src/lib/featureFlags.js';
import { SETTINGS_DEFAULTS, sanitizeSettings } from '../server/settings.js';

describe('feature flags', () => {
  it('a flag is on only when the settings say exactly true', () => {
    expect(flagOn({ featureFlags: { multiMachineDrive: true } }, 'multiMachineDrive')).toBe(true);
    expect(flagOn({ featureFlags: { multiMachineDrive: 'yes' } }, 'multiMachineDrive')).toBe(false);
    expect(flagOn({}, 'multiMachineDrive')).toBe(false);
    expect(flagOn(null, 'multiMachineDrive')).toBe(false);
    expect(flagOn({ featureFlags: { x: true } }, '')).toBe(false);
  });

  it('the core multi-machine flags exist and are off by default', () => {
    for (const f of ['multiMachineDrive', 'accessControl']) {
      expect(SETTINGS_DEFAULTS.featureFlags[f]).toBe(false);
      expect(sanitizeSettings({}).featureFlags[f]).toBe(false);
      expect(sanitizeSettings({ featureFlags: { [f]: true } }).featureFlags[f]).toBe(true);
    }
    expect(sanitizeSettings({}).auth).toBe('off');
    expect(sanitizeSettings({ auth: 'login' }).auth).toBe('login');
    expect(sanitizeSettings({ auth: 'nope' }).auth).toBe('off');
  });

  it('the old multiMachine flag turns the hub and node extensions on until their own switch is set', () => {
    expect(sanitizeSettings({}).extensions.hub).not.toBe(true);
    expect(sanitizeSettings({ featureFlags: { multiMachine: true } }).extensions).toMatchObject({ hub: true, node: true });
    expect(sanitizeSettings({ featureFlags: { multiMachine: true }, modules: { node: false } }).extensions).toMatchObject({ hub: true, node: false });
    expect(sanitizeSettings({ featureFlags: { multiMachine: true }, extensions: { hub: false } }).extensions.hub).toBe(false);
    expect(sanitizeSettings({ featureFlags: { multiMachine: true } }).featureFlags).not.toHaveProperty('multiMachine');
    // A module switch left true without the flag turns nothing on.
    expect(sanitizeSettings({ modules: { hub: true, node: true } }).extensions).toMatchObject({ hub: false, node: false });
    expect(sanitizeSettings({ modules: { hub: true }, extensions: { hub: true } }).extensions.hub).toBe(true);
  });
});
