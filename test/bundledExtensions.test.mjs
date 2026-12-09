/*
 * The extensions bundled with hooked (extensions/*): what makes a folder valid, that none is
 * compiled into the build any more, the tools the MCP server serves, the registry's handling of
 * lifecycles, and the settings migration from `modules`. Nothing here names an extension except
 * Cron, the pilot of the full contract: one added or removed needs no change in this file.
 */
import { describe, it, expect, vi, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { NAV_KEYS } from '../src/lib/nav.js';

const require = createRequire(import.meta.url);
const ROOT = path.join(import.meta.dirname, '..');
const DIR = path.join(ROOT, 'extensions');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-bundled-'));
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

const FOLDERS = fs.readdirSync(DIR).filter((d) => fs.existsSync(path.join(DIR, d, 'extension.json'))).sort();
const MANIFESTS = FOLDERS.map((id) => JSON.parse(fs.readFileSync(path.join(DIR, id, 'extension.json'), 'utf8')));
const exists = (...p) => fs.existsSync(path.join(ROOT, ...p));
const apiShims = (id) => fs.readdirSync(path.join(ROOT, 'src', 'routes', 'api'), { recursive: true })
  .filter((f) => f.endsWith('+server.js'))
  .filter((f) => fs.readFileSync(path.join(ROOT, 'src', 'routes', 'api', f), 'utf8').includes(`#extensions/${id}/api.js`));

describe('bundled extensions', () => {
  it('every folder holds a manifest named after it, and a README', () => {
    expect(FOLDERS.length).toBeGreaterThan(1);
    expect(exists('modules')).toBe(false);
    for (const m of MANIFESTS) {
      expect(m).toMatchObject({ label: expect.any(String), icon: expect.any(String), description: expect.any(String), api: 1 });
      expect(FOLDERS).toContain(m.id);
      expect(exists('extensions', m.id, 'README.md'), `extensions/${m.id}/README.md`).toBe(true);
      if (m.page) expect(NAV_KEYS).not.toContain(m.page.key);
    }
    expect(new Set(MANIFESTS.filter((m) => m.page).map((m) => m.page.key)).size).toBe(MANIFESTS.filter((m) => m.page).length);
  });

  it('no extension is legacy any more: none is compiled into the build', () => {
    expect(MANIFESTS.filter((m) => 'legacy' in m)).toEqual([]);
    expect(exists('src', 'lib', 'server', 'extensions.js')).toBe(false);
    expect(fs.readFileSync(path.join(ROOT, 'server', 'extensions.js'), 'utf8')).not.toMatch(/import\.meta\.glob/);
    expect(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).imports).not.toHaveProperty('#extensions/*');
  });

  // Every extension: no static route shadows its page or its API root (the catch-all routes serve
  // them), and no core server module is left behind for it. GitHub's PR viewers of the session dock
  // (/api/github/detail, diff, run…) are core routes that only share its URL prefix.
  it.each(MANIFESTS.map((m) => m.id))('%s follows the full contract: no shim', (id) => {
    const m = MANIFESTS.find((x) => x.id === id);
    if (m.page) expect(exists('src', 'routes', m.page.key)).toBe(false);
    expect(exists('src', 'routes', 'api', id, '+server.js')).toBe(false);
    expect(apiShims(id)).toEqual([]);
    // The apps render extensions natively or through `desktop.view`: a ui/ folder is never loaded.
    expect(exists('extensions', id, 'ui')).toBe(false);
  });

  it('the features that became extensions left no module in the core', () => {
    for (const f of ['memory', 'skills', 'digests', 'digestScheduler', 'warmup', 'remoteControl', 'autoPull', 'worktreeCleanup', 'autoTags', 'panels', 'grafanaGateway', 'queryResult']) {
      expect(exists('server', f + '.js'), `server/${f}.js`).toBe(false);
    }
    for (const c of ['Memory', 'Skills', 'Prompts', 'Digest', 'Stats', 'Trace', 'QueryWindow', 'QueryChart']) expect(exists('src', 'lib', 'components', c + '.svelte'), c).toBe(false);
  });
});

describe('extension tools', () => {
  it('the MCP server serves the tools of the files it is told, in order, never a core tool twice', () => {
    const mcp = require('../mcp/server.cjs');
    const files = FOLDERS.map((id) => path.join(DIR, id, 'tools.cjs')).filter((f) => fs.existsSync(f));
    const all = mcp.extensionTools(files.join(',')).map((t) => t.name);
    for (const n of all) expect(mcp.TOOLS.some((t) => t.name === n)).toBe(false);
    expect(new Set(all).size).toBe(all.length);
    expect(mcp.extensionTools('').length).toBe(0);
    const names = (file) => mcp.extensionTools(file).map((t) => t.name);
    const reversed = [...files].reverse();
    expect(mcp.extensionTools(reversed.join(',')).map((t) => t.name)).toEqual(reversed.flatMap(names));
  });

  it('a server started by hand serves every bundled extension, by id', () => {
    const { toolFilesOnDisk } = require('../mcp/extensionTools.cjs');
    const files = toolFilesOnDisk(ROOT, path.join(TMP, 'none'));
    expect(files.map((f) => path.basename(path.dirname(f)))).toEqual(FOLDERS.filter((id) => exists('extensions', id, 'tools.cjs')));
  });
});

describe('the bundled extensions in the registry', () => {
  it('all load at runtime, with no error, and give no tool twice', async () => {
    vi.resetModules();
    process.env.HOOKED_DATA_DIR = TMP;
    process.env.HOOKED_EXTENSIONS_DIR = path.join(TMP, 'installed');
    delete process.env.HOOKED_BUNDLED_EXTENSIONS_DIR;
    delete globalThis[Symbol.for('hooked.extensions')];
    const ext = await import('../server/extensions.js');
    await ext.bootExtensions({ service: false });
    const listed = ext.listExtensions({ extensions: {} });
    expect(listed.rejected).toEqual([]);
    expect(listed.extensions.map((e) => e.id)).toEqual(FOLDERS);
    for (const e of listed.extensions) expect(e, e.id).toMatchObject({ legacy: false, source: 'bundled', errors: [] });
    expect(ext.reservedTags()).toEqual(['incognito', 'pr-approved', 'pr-changes-requested']);
    const tools = listed.extensions.flatMap((e) => e.tools);
    expect(new Set(tools).size).toBe(tools.length);
    delete globalThis[Symbol.for('hooked.extensions')];
  }, 60000);

  it('a folder that still says legacy is rejected', async () => {
    vi.resetModules();
    const installed = path.join(TMP, 'installed2');
    fs.mkdirSync(path.join(installed, 'sneaky'), { recursive: true });
    fs.writeFileSync(path.join(installed, 'sneaky', 'extension.json'), JSON.stringify({ id: 'sneaky', label: 'S', api: 1, legacy: true }));
    process.env.HOOKED_EXTENSIONS_DIR = installed;
    process.env.HOOKED_BUNDLED_EXTENSIONS_DIR = path.join(TMP, 'no-bundled');
    delete globalThis[Symbol.for('hooked.extensions')];
    const ext = await import('../server/extensions.js');
    await ext.reloadExtension('sneaky');
    expect(ext.listExtensions().rejected).toEqual([expect.objectContaining({ id: 'sneaky', error: expect.stringContaining('legacy') })]);
    delete globalThis[Symbol.for('hooked.extensions')];
    delete process.env.HOOKED_BUNDLED_EXTENSIONS_DIR;
  });
});
