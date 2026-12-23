/*
 * The keys extensions add to hooked's settings (extensions/<id>/settings.json, server/settingsSchema.js).
 *
 * The characterization part replays inputs whose sanitize() output was captured before these keys
 * left the core (test/fixtures/settings/sanitize-before-extensions.json, never recaptured): with the
 * bundled extensions on, every key must come out exactly as it did.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-ext-settings-'));
process.env.HOOKED_DATA_DIR = TMP;

const BEFORE = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'settings', 'sanitize-before-extensions.json'), 'utf8'));
const OWNERS = {
  warmup: 'warmup', digest: 'digest', remoteControlProjects: 'remote-control', autoPullProjects: 'auto-pull',
  'worktrees.cleanup': 'worktree-cleanup', promptLibrary: 'prompts', showWork: 'show-work', prGate: 'pr-gate',
  autoTags: 'auto-tags', autoPrWatch: 'github', autoPrReviewTag: 'github', 'featureFlags.showPanels': 'panels',
};

// Sub-keys an extension added after the capture: dropped before comparing, so the fixture keeps
// checking every key it knew, byte for byte, without being recaptured.
const ADDED = { digest: ['instructions', 'provider'] };
const known = (k, v) => {
  if (!ADDED[k] || !v || typeof v !== 'object') return v;
  const out = { ...v };
  for (const sub of ADDED[k]) delete out[sub];
  return out;
};

let S;
let ON_AT_CAPTURE;
let schema;
beforeAll(async () => {
  S = await import('../server/settings.js');
  schema = await import('../server/settingsSchema.js');
  ({ ON_AT_CAPTURE } = await import('./bundledSettings.mjs'));
  await (await import('./bundledSettings.mjs')).registerBundledSettings();
});
// Core flags added after the capture (multiple machines, access control): absent from it, off by default.
const ADDED_FLAGS = ['multiMachineDrive', 'accessControl', 'proxyAuth'];
const asCaptured = (k, v) => (k === 'featureFlags' && v && typeof v === 'object'
  ? Object.fromEntries(Object.entries(v).filter(([f, on]) => !(ADDED_FLAGS.includes(f) && on === false)))
  : v);
const disk = () => JSON.parse(fs.readFileSync(S.SETTINGS_FILE, 'utf8'));
const reset = (obj) => fs.writeFileSync(S.SETTINGS_FILE, JSON.stringify(obj));

describe('the same result as before the keys moved', () => {
  it('defaults', () => {
    reset({ extensions: ON_AT_CAPTURE });
    const s = S.readSettings();
    for (const [k, v] of Object.entries(BEFORE.defaults)) expect(asCaptured(k, known(k, s[k])), k).toEqual(v);
  });

  it.each(BEFORE.cases.map((c, i) => [i, c]))('case %i', (_i, { input, output }) => {
    // The captured output ignored the switches; here every extension that owns a key is on.
    const s = S.sanitizeSettings({ ...input, extensions: { ...ON_AT_CAPTURE } });
    for (const [k, v] of Object.entries(output)) expect(asCaptured(k, known(k, s[k])), `${k} of ${JSON.stringify(input).slice(0, 200)}`).toEqual(v);
  });

  it('every moved key is declared by the extension that owns it', () => {
    for (const [key, id] of Object.entries(OWNERS)) expect(Object.keys(S.extensionSettingSpec(id)), id).toContain(key);
  });

  it('the core declares none of them, and its default navigation names no extension', () => {
    for (const key of Object.keys(OWNERS)) {
      const [a, b] = key.split('.');
      expect(b ? S.SETTINGS_DEFAULTS[a]?.[b] : S.SETTINGS_DEFAULTS[a], key).toBeUndefined();
    }
    expect(S.SETTINGS_DEFAULTS.navTabs).toEqual(['sessions']);
    expect(S.defaultNavTabs()).toEqual(['sessions', 'stats', 'digest', 'memory', 'github']);
  });
});

describe('an extension switched off', () => {
  it('loses its keys from the settings, keeps them on disk, and gets them back when switched on', () => {
    reset({ extensions: { 'pr-gate': true } });
    S.writeSettings({ warmup: { enabled: true, at: '07:00', mode: 'fixed' }, worktrees: { location: '/wt', cleanup: { onArchive: true, inactiveDays: 3 } }, featureFlags: { showPanels: true }, prGate: false });
    const off = S.writeSettings({ extensions: { warmup: false, 'worktree-cleanup': false, panels: false, 'pr-gate': false } });
    expect(off).not.toHaveProperty('warmup');
    expect(off).not.toHaveProperty('prGate');
    expect(off.worktrees).toEqual({ location: '/wt', autoName: true, nameInstructions: '' });
    expect(off.featureFlags).toEqual({ dockActions: false, multiMachineDrive: false, accessControl: false, proxyAuth: false });
    expect(S.readSettings()).toEqual(off);
    expect(disk().warmup).toMatchObject({ enabled: true, at: '07:00', mode: 'fixed' });
    expect(disk().worktrees.cleanup).toEqual({ onArchive: true, inactiveDays: 3 });
    expect(disk().featureFlags.showPanels).toBe(true);
    expect(disk().prGate).toBe(false);

    // A patch of a key nobody owns is ignored: no write, the disk keeps its value.
    const after = S.writeSettings({ warmup: { enabled: false }, prGate: true, featureFlags: { dockActions: true, showPanels: false }, worktrees: { location: '/wt2' } });
    expect(after).not.toHaveProperty('warmup');
    expect(disk().warmup.enabled).toBe(true);
    expect(disk().prGate).toBe(false);
    expect(disk().featureFlags).toEqual({ dockActions: true, multiMachineDrive: false, accessControl: false, proxyAuth: false, showPanels: true });
    expect(disk().worktrees).toMatchObject({ location: '/wt2', cleanup: { onArchive: true, inactiveDays: 3 } });

    const on = S.writeSettings({ extensions: { warmup: true, 'worktree-cleanup': true, panels: true, 'pr-gate': true } });
    expect(on.warmup).toMatchObject({ enabled: true, at: '07:00', mode: 'fixed' });
    expect(on.worktrees.cleanup).toEqual({ onArchive: true, inactiveDays: 3 });
    expect(on.featureFlags).toEqual({ dockActions: true, multiMachineDrive: false, accessControl: false, proxyAuth: false, showPanels: true });
    expect(on.prGate).toBe(false);
  });

  it('keeps the disk keys of an extension that is not loaded (boot, uninstalled)', () => {
    reset({ someExtension: { a: 1 }, featureFlags: { unknownFlag: true } });
    S.writeSettings({ speechLang: 'en-US' });
    expect(disk()).toMatchObject({ someExtension: { a: 1 }, featureFlags: { unknownFlag: true }, speechLang: 'en-US' });
    expect(S.readSettings()).not.toHaveProperty('someExtension');
  });

  it('does not carry a deleted entry of a core map over from the disk', () => {
    reset({ providers: { claude: 'auto', pi: 'auto', gone: { engine: 'acp', command: 'x' } } });
    S.writeSettings({ providers: { claude: 'auto', pi: 'auto' } });
    expect(disk().providers).not.toHaveProperty('gone');
  });

  it('a client with a view from before the extension was on does not reset its nested key', () => {
    reset({ worktrees: { cleanup: { onArchive: true, inactiveDays: 5 } }, featureFlags: { showPanels: true } });
    expect(S.writeSettings({ worktrees: { location: '/x' } }).worktrees.cleanup).toEqual({ onArchive: true, inactiveDays: 5 });
    expect(S.writeSettings({ featureFlags: { dockActions: true } }).featureFlags).toEqual({ dockActions: true, multiMachineDrive: false, accessControl: false, proxyAuth: false, showPanels: true });
  });

  it('leaves navTabs unwritten until set, so the default follows the extensions loaded', () => {
    reset({});
    S.writeSettings({ speechLang: 'fr-FR' });
    expect(disk()).not.toHaveProperty('navTabs');
    expect(S.readSettings().navTabs).toEqual(['sessions', 'stats', 'digest', 'memory', 'github']);
    S.writeSettings({ navTabs: ['sessions', 'github'] });
    expect(disk().navTabs).toEqual(['sessions', 'github']);
  });
});

describe('the schema', () => {
  const ok = (spec) => schema.settingsSchemaError(spec);

  it('every bundled settings.json passes it', () => {
    for (const id of new Set(Object.values(OWNERS))) expect(S.extensionSettingSpec(id), id).not.toBeNull();
  });

  it('rejects what it cannot read', () => {
    expect(ok([])).toBe('settings.json is not an object');
    expect(ok({ x: { type: 'date', default: 1 } })).toContain('type must be one of');
    expect(ok({ x: { type: 'string', pattern: '(', default: '' } })).toContain('pattern is not a regular expression');
    expect(ok({ x: { type: 'list', items: { type: 'nope' } } })).toContain('"x".items: type must be one of');
    expect(ok({ x: { type: 'object', properties: { y: { type: 'integer', max: 3, default: 4 } } } })).toContain('default y must be at most 3');
    expect(ok({ x: { type: 'list', label: 'L', items: { type: 'integer' }, default: [] } })).toContain('edits text items only');
  });

  it('reads leniently for sanitize and strictly for a form', () => {
    const bool = { type: 'bool', default: true };
    expect(schema.resolveSetting(bool, 'yes')).toBe(true);
    expect(schema.resolveSetting(bool, null)).toBe(false);
    expect(schema.resolveSetting(bool, undefined)).toBe(true);
    expect(schema.checkSetting(bool, 'yes')).toBe('must be true or false');
    const n = { type: 'integer', min: 0, clampMax: 10, default: 0 };
    expect(schema.resolveSetting(n, 50)).toBe(10);
    expect(schema.resolveSetting(n, -1)).toBe(0);
    expect(schema.checkSetting(n, 1.5)).toBe('must be a whole number');
    const list = { type: 'list', items: { type: 'string', pattern: '^/' }, default: [] };
    expect(schema.resolveSetting(list, ['/a', 'b'])).toEqual(['/a']);
    expect(schema.checkSetting(list, ['/a', 'b'])).toBe('an item has the wrong format');
    expect(schema.checkSetting({ type: 'string', format: 'model', default: 'haiku' }, 'gpt')).toBe('must be a valid model');
  });

  it('gives the automatic form only the entries with a label', () => {
    expect(schema.formEntries({
      'x.a': { type: 'integer', label: 'A', min: 1, max: 5, default: 2 },
      'x.b': { type: 'select', label: 'B', options: ['p', { value: 'q', label: 'Q' }], default: 'p' },
      'x.c': { type: 'bool', default: false },
    })).toEqual([
      { key: 'x.a', type: 'number', label: 'A', default: 2, min: 1, max: 5 },
      { key: 'x.b', type: 'select', label: 'B', default: 'p', options: [{ value: 'p', label: 'p' }, { value: 'q', label: 'Q' }] },
    ]);
  });
});
