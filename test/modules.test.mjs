/*
 * hooked's modules (modules/index.js, server/moduleState.js, server/modules.js): what makes a
 * folder a module, the settings switch, the tools each session gets, and the loops that follow the
 * switch. Nothing here names a module: a module added or removed needs no change in this file.
 */
import { describe, it, expect, vi, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { MODULES, MODULE_IDS, moduleOn, moduleActive, moduleFlag, moduleOfPage, sanitizeModules } from '../modules/index.js';
import { NAV_TABS, NAV_KEYS, pageAvailable } from '../src/lib/nav.js';

const require = createRequire(import.meta.url);
const ROOT = path.join(import.meta.dirname, '..');
const DIR = path.join(ROOT, 'modules');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-modules-'));
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

// The folders that hold a module, read from disk rather than from the code under test.
const FOLDERS = fs.readdirSync(DIR).filter((d) => fs.existsSync(path.join(DIR, d, 'manifest.js'))).sort();
const withTools = MODULE_IDS.filter((id) => fs.existsSync(path.join(DIR, id, 'tools.cjs')));
// Modules behind no feature flag: on by default, so the switch tests below can use them.
const UNFLAGGED = MODULE_IDS.filter((id) => !moduleFlag(id));
const FLAGGED = MODULES.filter((m) => m.flag);
const withPage = MODULES.filter((m) => m.page);
const exists = (...p) => fs.existsSync(path.join(ROOT, ...p));

describe('module list', () => {
  it('every folder with a manifest is a module, named after its folder', () => {
    expect(FOLDERS.length).toBeGreaterThan(0);
    expect([...MODULE_IDS].sort()).toEqual(FOLDERS);
    for (const m of MODULES) {
      expect(m).toMatchObject({ id: expect.any(String), label: expect.any(String), icon: expect.any(String), description: expect.any(String), order: expect.any(Number) });
      expect(exists('modules', m.id, 'manifest.js')).toBe(true);
      // `page` is optional (a module may bring no page); `flag` names a feature flag of the settings.
      if (m.page !== undefined) {
        expect(m.page).toEqual(expect.any(String));
        expect(moduleOfPage(m.page)).toBe(m.id);
      }
      if (m.flag !== undefined) expect(m.flag).toEqual(expect.any(String));
    }
    expect(moduleOfPage(undefined)).toBeNull();
    expect(moduleOfPage('sessions')).toBeNull();
    expect(MODULES.map((m) => m.order)).toEqual([...MODULES.map((m) => m.order)].sort((a, b) => a - b));
  });

  it('every module has its page (if it has one), its API shim, a server lifecycle and a README', () => {
    for (const m of MODULES) {
      if (m.page) {
        expect(exists('src', 'routes', m.page, '+page.svelte'), `src/routes/${m.page}/+page.svelte`).toBe(true);
        expect(fs.readFileSync(path.join(ROOT, 'src', 'routes', m.page, '+page.svelte'), 'utf8')).toContain(`<ModuleGate id="${m.id}">`);
      }
      expect(exists('modules', m.id, 'server', 'index.js'), `modules/${m.id}/server/index.js`).toBe(true);
      expect(exists('modules', m.id, 'README.md'), `modules/${m.id}/README.md`).toBe(true);
      if (exists('modules', m.id, 'api.js')) {
        const shims = fs.readdirSync(path.join(ROOT, 'src', 'routes', 'api'), { recursive: true })
          .filter((f) => f.endsWith('+server.js'))
          .filter((f) => fs.readFileSync(path.join(ROOT, 'src', 'routes', 'api', f), 'utf8').includes(`#modules/${m.id}/api.js`));
        expect(shims.length, `an API route re-exporting modules/${m.id}/api.js`).toBeGreaterThan(0);
      }
    }
  });

  it('the navigation and the settings take every module page, in order', () => {
    for (const m of withPage) {
      const tab = NAV_TABS.find((t) => t.key === m.page);
      expect(tab).toMatchObject({ label: m.label, icon: m.icon, href: '/' + m.page, module: m.id });
    }
    expect(NAV_TABS.map((t) => t.order)).toEqual([...NAV_TABS.map((t) => t.order)].sort((a, b) => a - b));
    expect(new Set(NAV_KEYS).size).toBe(NAV_KEYS.length); // no module takes a core page's key
    expect(NAV_TABS.filter((t) => t.module).length).toBe(withPage.length); // a page-less module has no tab
  });

  it('a module behind a feature flag is active only with its switch and its flag on', async () => {
    const { SETTINGS_DEFAULTS } = await import('../server/settings.js');
    const FLAG_NAMES = Object.keys(SETTINGS_DEFAULTS.featureFlags);
    for (const m of FLAGGED) {
      expect(FLAG_NAMES, `${m.id}: flag ${m.flag} is in FEATURE_FLAGS`).toContain(m.flag);
      expect(moduleOn({}, m.id)).toBe(false); // qjoly/main: moduleOn checks the manifest flag itself
      expect(moduleOn({ featureFlags: { [m.flag]: true } }, m.id)).toBe(true);
      expect(moduleActive({}, m.id)).toBe(false);
      expect(moduleActive({ featureFlags: { [m.flag]: true } }, m.id)).toBe(true);
      expect(moduleActive({ featureFlags: { [m.flag]: true }, modules: { [m.id]: false } }, m.id)).toBe(false);
      if (m.page) {
        expect(pageAvailable(m.page, {})).toBe(false);
        expect(pageAvailable(m.page, { featureFlags: { [m.flag]: true } })).toBe(true);
      }
    }
    for (const id of UNFLAGGED) expect(moduleActive({}, id)).toBe(moduleOn({}, id));
  });

  it('a module is on unless switched off, and the settings keep one boolean per module', () => {
    const [a, b] = MODULE_IDS;
    expect(moduleOn({}, a)).toBe(true);
    expect(moduleOn({}, UNFLAGGED[0])).toBe(true);
    expect(moduleOn({ modules: { [a]: false } }, a)).toBe(false);
    if (b) expect(moduleOn({ modules: { [a]: false } }, b)).toBe(true);
    const all = Object.fromEntries(MODULE_IDS.map((id) => [id, true]));
    expect(sanitizeModules(null)).toEqual(all);
    expect(sanitizeModules({ [a]: false, ...(b ? { [b]: 'no' } : {}), bogus: false })).toEqual({ ...all, [a]: false });
  });
});

describe('module tools', () => {
  it('the MCP server serves the tools of the modules it is told are on, never a core tool twice', () => {
    const mcp = require('../mcp/server.cjs');
    const all = mcp.moduleTools(undefined).map((t) => t.name);
    for (const n of all) expect(mcp.TOOLS.some((t) => t.name === n)).toBe(false);
    expect(new Set(all).size).toBe(all.length);
    expect(mcp.moduleTools('').length).toBe(0);
    for (const id of withTools) {
      const own = require(path.join(DIR, id, 'tools.cjs')).tools.map((t) => t.name);
      expect(mcp.moduleTools(id).map((t) => t.name)).toEqual(own);
      const others = MODULE_IDS.filter((x) => x !== id).join(',');
      expect(mcp.moduleTools(others).some((t) => own.includes(t.name))).toBe(false);
    }
  });

  it('each module with tools ships a pi package that registers them as hooked_* tools', async () => {
    for (const id of withTools) {
      const pkg = JSON.parse(fs.readFileSync(path.join(DIR, id, 'pi', 'package.json'), 'utf8'));
      expect(pkg.keywords).toContain('pi-package');
      const registered = [];
      const { default: ext } = await import(path.join(DIR, id, 'pi', pkg.pi.extensions[0]));
      ext({ registerTool: (t) => registered.push(t.name) });
      expect(registered).toEqual(require(path.join(DIR, id, 'tools.cjs')).tools.map((t) => 'hooked_' + t.name));
    }
  });

  it('pi sessions get the pi packages of the modules that are on', async () => {
    const { modulePiPackages, enabledModuleIds } = await import('../server/moduleState.js');
    // A module behind a feature flag only counts once its flag is on.
    const featureFlags = Object.fromEntries(FLAGGED.map((m) => [m.flag, true]));
    const pkgs = modulePiPackages({ modules: {}, featureFlags });
    for (const id of withTools) {
      expect(pkgs).toContain(path.join(DIR, id, 'pi'));
      expect(modulePiPackages({ modules: { [id]: false }, featureFlags })).not.toContain(path.join(DIR, id, 'pi'));
    }
    const [a] = UNFLAGGED;
    expect(enabledModuleIds({ modules: { [a]: false } })).toEqual(UNFLAGGED.filter((x) => x !== a));
    for (const m of FLAGGED) expect(enabledModuleIds({ featureFlags: { [m.flag]: true } })).toContain(m.id);
  });
});

describe('module lifecycle', () => {
  it('starts a module that is on, stops it when switched off, and hands it the settings otherwise', async () => {
    vi.resetModules();
    process.env.HOOKED_DATA_DIR = TMP;
    const [a] = UNFLAGGED;
    const rest = MODULE_IDS.filter((x) => x !== a);
    const calls = [];
    vi.doMock(`../modules/${a}/server/index.js`, () => ({ default: {
      start: (ctx) => calls.push(['start', ctx.service]),
      stop: () => calls.push(['stop']),
      applySettings: () => calls.push(['apply']),
    } }));
    // the other modules' loops stay off during the test
    for (const id of rest) vi.doMock(`../modules/${id}/server/index.js`, () => ({ default: {} }));
    delete globalThis[Symbol.for('hooked.modules')];
    const { bootModules, applyModuleSettings, moduleAvailability } = await import('../server/modules.js');
    bootModules({ service: true });
    applyModuleSettings({ modules: { [a]: true } });
    applyModuleSettings({ modules: { [a]: false } });
    applyModuleSettings({ modules: { [a]: false } });
    applyModuleSettings({ modules: {} });
    expect(calls).toEqual([['start', true], ['apply'], ['stop'], ['start', true]]);
    // every module is known to the registry, by its folder
    expect(Object.keys(moduleAvailability()).sort()).toEqual(FOLDERS);
    for (const id of MODULE_IDS) vi.doUnmock(`../modules/${id}/server/index.js`);
    delete globalThis[Symbol.for('hooked.modules')];
  });

  it('a flagged module starts and stops with its feature flag, without a restart', async () => {
    const m = FLAGGED[0];
    if (!m) return;
    vi.resetModules();
    process.env.HOOKED_DATA_DIR = TMP;
    const calls = [];
    vi.doMock(`../modules/${m.id}/server/index.js`, () => ({ default: {
      start: () => calls.push('start'), stop: () => calls.push('stop'), applySettings: () => calls.push('apply'),
    } }));
    for (const id of MODULE_IDS.filter((x) => x !== m.id)) vi.doMock(`../modules/${id}/server/index.js`, () => ({ default: {} }));
    delete globalThis[Symbol.for('hooked.modules')];
    const { bootModules, applyModuleSettings } = await import('../server/modules.js');
    bootModules({ service: false }); // the settings in TMP have no flag on: stays stopped
    const on = { featureFlags: { [m.flag]: true } };
    applyModuleSettings(on);
    applyModuleSettings(on);
    applyModuleSettings({ featureFlags: { [m.flag]: false } });
    applyModuleSettings({ ...on, modules: { [m.id]: false } });
    expect(calls).toEqual(['start', 'apply', 'stop']);
    for (const id of MODULE_IDS) vi.doUnmock(`../modules/${id}/server/index.js`);
    delete globalThis[Symbol.for('hooked.modules')];
  });
});
