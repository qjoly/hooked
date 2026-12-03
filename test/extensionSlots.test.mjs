/*
 * The contributions added for the features that became extensions: a settings section
 * (`contributes.settingsSection`, ui/Settings.svelte compiled next to the page), the
 * `requiresCapability` flag (`claudeAccount` as its alias), and the core's compatibility forward to an extension route.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-ext-slots-'));
const INSTALLED = path.join(TMP, 'installed');
process.env.HOOKED_DATA_DIR = path.join(TMP, 'data');
process.env.HOOKED_EXTENSIONS_DIR = INSTALLED;
process.env.HOOKED_BUNDLED_EXTENSIONS_DIR = path.join(TMP, 'bundled');
for (const d of [process.env.HOOKED_DATA_DIR, INSTALLED, process.env.HOOKED_BUNDLED_EXTENSIONS_DIR]) fs.mkdirSync(d, { recursive: true });

const ext = await import('../server/extensions.js');
const { compileExtensionPage, extensionPageFile } = await import('../server/extensionPages.js');
const { writeSettings, readSettings } = await import('../server/settings.js');

const place = (id, files) => {
  const dir = path.join(INSTALLED, id);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
};

const SECTION = '<script>import { settings } from \'@hooked/ext/ui\'; import { shared } from \'./shared.js\';</script><h2>{shared} {settings.speechLang}</h2>';
const PAGE = '<script>let { rest } = $props(); import { shared } from \'./shared.js\';</script><p>{shared} {rest}</p>';

beforeAll(async () => {
  place('slotted', {
    'extension.json': { id: 'slotted', label: 'Slotted', api: 1, claudeAccount: true, page: { key: 'slotted', order: 5 }, contributes: { settingsSection: { title: 'Slotted', order: 3 } } },
    'ui/Page.svelte': PAGE,
    'ui/Settings.svelte': SECTION,
    'ui/shared.js': "export const shared = 'S';",
    'api.js': "export default (ctx) => ({ '': { GET: () => ctx.json({ last: 42 }), POST: async (r) => ctx.json({ got: await ctx.readJson(r) }) } });",
  });
  place('section-only', {
    'extension.json': { id: 'section-only', label: 'Section only', api: 1, contributes: { settingsSection: { title: 'Only', requiresCapability: 'mcp' } } },
    'ui/Settings.svelte': '<p>only</p>',
  });
  await ext.bootExtensions({ service: false });
}, 60000);

describe('settings section', () => {
  it('compiles ui/Settings.svelte next to the page, with their shared code in a chunk', () => {
    const e = ext.listExtensions().extensions.find((x) => x.id === 'slotted');
    // `claudeAccount: true` is the older spelling of requiresCapability 'account'.
    expect(e).toMatchObject({ active: true, errors: [], requiresCapability: 'account', settingsSection: { title: 'Slotted', order: 3, requiresCapability: null } });
    expect(e.pageModule).toMatch(/^\/_ext\/slotted\/[0-9a-f]{16}\/page\.js$/);
    expect(e.settingsModule).toBe(e.pageModule.replace('page.js', 'settings.js'));
    const dir = path.dirname(extensionPageFile(e.settingsModule.slice('/_ext/'.length)));
    for (const f of fs.readdirSync(dir)) {
      expect(extensionPageFile(`slotted/${path.basename(dir)}/${f}`)).toBe(path.join(dir, f));
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      // Only the shared runtime and the sibling chunk: nothing else is imported.
      for (const m of src.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)) expect(m[1]).toMatch(/^\.\/chunk-[\w-]+\.js$/);
    }
  });

  it('an extension may have a settings section and no page', () => {
    const e = ext.listExtensions().extensions.find((x) => x.id === 'section-only');
    expect(e).toMatchObject({ active: true, page: null, pageModule: null, requiresCapability: null, settingsSection: { requiresCapability: 'mcp' } });
    expect(e.settingsModule).toMatch(/\/settings\.js$/);
  });

  it('reuses a compiled section after a restart', async () => {
    const dir = path.join(INSTALLED, 'section-only');
    await expect(compileExtensionPage({ id: 'section-only', hash: 'fixed', srcDir: dir, page: false, settings: true })).resolves.toMatchObject({ cached: false, url: null });
    await expect(compileExtensionPage({ id: 'section-only', hash: 'fixed', srcDir: dir, page: false, settings: true })).resolves.toMatchObject({ cached: true });
  }, 30000);
});

describe('compatibility forward (callExtensionRoute)', () => {
  it('calls the route with its method and body, and reads its JSON', async () => {
    expect(await ext.callExtensionRoute('slotted', '')).toEqual({ status: 200, data: { last: 42 } });
    expect(await ext.callExtensionRoute('slotted', '', { method: 'POST', body: { a: 1 } })).toEqual({ status: 200, data: { got: { a: 1 } } });
  });

  it('answers extension_off for a switched-off extension, null for an unknown one', async () => {
    writeSettings({ extensions: { slotted: false } });
    ext.applyExtensionSettings();
    expect(await ext.callExtensionRoute('slotted', '')).toMatchObject({ status: 404, data: { code: 'extension_off' } });
    writeSettings({ extensions: { slotted: true } });
    ext.applyExtensionSettings();
    expect(await ext.callExtensionRoute('nope', '')).toBeNull();
  });

  it('extensionOffResponse: null while on, the same 404 extension_off while off, 404 for an unknown id', async () => {
    expect(await ext.extensionOffResponse('slotted')).toBeNull();
    writeSettings({ extensions: { slotted: false } });
    ext.applyExtensionSettings();
    const off = await ext.extensionOffResponse('slotted');
    expect(off.status).toBe(404);
    expect(await off.json()).toMatchObject({ code: 'extension_off' });
    writeSettings({ extensions: { slotted: true } });
    ext.applyExtensionSettings();
    expect((await ext.extensionOffResponse('nope')).status).toBe(404);
  });
});

describe('lens, window, tool chips, code blocks, review filters, tools, instructions, phases, tags', () => {
  beforeAll(async () => {
    place('slots-all', {
      'extension.json': {
        id: 'slots-all', label: 'All slots', api: 1, toolsWhen: 'featureFlags.dockActions',
        contributes: {
          lens: { key: 'x-ray', label: 'X-ray', kbd: '7' }, window: { title: 'W' }, tags: ['x-done'],
          toolChip: [{ match: '__x_query$', label: 'View' }], codeBlock: [{ lang: '^xql$', label: 'Run', needsMeta: '^db$' }],
          reviewFilter: [{ id: 'xrays', label: 'Hide X-rays', match: ['\\.xray$'] }],
        },
      },
      'ui/Lens.svelte': "<script>let { id, active } = $props();</script><p>{id} {active}</p>",
      'ui/Window.svelte': "<script>let { props, onclose } = $props();</script><button onclick={onclose}>{props.q}</button>",
      // A description quoting require("…") is text, not an import.
      'tools.cjs': "module.exports = () => ({ tools: [{ name: 'x_tool', after: 'search_sessions', description: 'call require(\"@rune/ui\") in Luau', inputSchema: { type: 'object' } }] });",
      'server/index.js': `
        const seen = (globalThis[Symbol.for('hooked.test.slots')] ??= []);
        export default {
          afterResume: () => seen.push('afterResume'),
          instructions: (settings) => (settings.prGate ? 'Mind the X-ray.' : null),
          suggestTags: async (id) => ['x-' + id],
        };`,
    });
    await ext.reloadExtension('slots-all');
  }, 60000);

  it('lists and compiles every slot', () => {
    const e = ext.listExtensions().extensions.find((x) => x.id === 'slots-all');
    expect(e).toMatchObject({ active: true, errors: [], lens: { key: 'x-ray', kbd: '7' }, toolChip: [{ label: 'View' }], codeBlock: [{ label: 'Run' }],
      reviewFilter: [{ id: 'xrays', label: 'Hide X-rays' }] });
    expect(e.lensModule).toMatch(/\/lens\.js$/);
    expect(e.windowModule).toMatch(/\/window\.js$/);
    expect(e.tools).toEqual(['x_tool']);
    expect(ext.reservedTags()).toContain('x-done');
  });

  it('offers the tools only while their setting is on', () => {
    const files = (on) => ext.sessionToolFiles('id', { ...readSettings(), featureFlags: { dockActions: on } }).filter((f) => f.includes('slots-all'));
    expect(files(false)).toEqual([]);
    expect(files(true)).toHaveLength(1);
  });

  it('joins the instructions of the active extensions, given the launch settings', () => {
    expect(ext.sessionInstructions({ ...readSettings(), prGate: true })).toContain('Mind the X-ray.');
    expect(ext.sessionInstructions({ ...readSettings(), prGate: false })).not.toContain('Mind the X-ray.');
  });

  it('runs afterResume once the boot resumed, and at the start of an extension started later', () => {
    const seen = globalThis[Symbol.for('hooked.test.slots')];
    expect(seen).toEqual([]);
    ext.extensionsAfterResume();
    ext.extensionsAfterResume();
    expect(seen).toEqual(['afterResume']);
    writeSettings({ extensions: { 'slots-all': false } });
    ext.applyExtensionSettings();
    writeSettings({ extensions: { 'slots-all': true } });
    ext.applyExtensionSettings();
    expect(seen).toEqual(['afterResume', 'afterResume']);
  });

  it('asks the first active extension with suggestTags', async () => {
    expect(await ext.suggestSessionTags('s1')).toEqual({ tags: ['x-s1'] });
    writeSettings({ extensions: { 'slots-all': false } });
    expect(await ext.suggestSessionTags('s1', { ...readSettings(), extensions: { 'slots-all': false } })).toBeNull();
    writeSettings({ extensions: { 'slots-all': true } });
  });
});

describe('a UI that does not compile', () => {
  beforeAll(async () => {
    place('broken-ui', {
      'extension.json': { id: 'broken-ui', label: 'Broken UI', api: 1, page: { key: 'broken-ui' } },
      'ui/Page.svelte': '<script>let x = ;</script><p>{x}</p>',
      'tools.cjs': "module.exports = () => ({ tools: [{ name: 'broken_ui_tool', description: 'd', inputSchema: { type: 'object' } }] });",
      'api.js': "export default (ctx) => ({ '': { GET: () => ctx.json({ ok: true }) } });",
    });
    await ext.reloadExtension('broken-ui');
  }, 60000);

  it('costs the UI only: the extension stays loaded, its tools and routes stay on', async () => {
    const { extensions, rejected } = ext.listExtensions();
    expect(rejected.map((r) => r.id)).not.toContain('broken-ui');
    const e = extensions.find((x) => x.id === 'broken-ui');
    expect(e).toMatchObject({ active: true, pageModule: null });
    expect(e.uiError).toMatch(/\S/);
    expect(e.uiError.length).toBeLessThanOrEqual(2000);
    expect(ext.sessionToolFiles().some((f) => f.includes(`${path.sep}broken-ui${path.sep}`))).toBe(true);
    expect(await ext.callExtensionRoute('broken-ui', '')).toEqual({ status: 200, data: { ok: true } });
  });
});

describe('boot', () => {
  it('tells when it is still loading, and resolves once every extension is loaded', async () => {
    place('late-ui', {
      'extension.json': { id: 'late-ui', label: 'Late UI', api: 1, page: { key: 'late-ui' } },
      'ui/Page.svelte': '<p>late</p>',
      'tools.cjs': "module.exports = () => ({ tools: [{ name: 'late_ui_tool', description: 'd', inputSchema: { type: 'object' } }] });",
    });
    const boot = ext.bootExtensions({ service: false });
    expect(ext.extensionsBooting()).toBe(true);
    await ext.extensionsReady();
    expect(ext.extensionsBooting()).toBe(false);
    expect(ext.sessionToolFiles().some((f) => f.includes(`${path.sep}late-ui${path.sep}`))).toBe(true);
    await boot;
  }, 60000);

  it('holds a request to an extension not loaded yet until the boot ends', async () => {
    place('late-route', {
      'extension.json': { id: 'late-route', label: 'Late route', api: 1 },
      'api.js': "export default (ctx) => ({ '': { GET: () => ctx.json({ late: true }) } });",
    });
    ext.bootExtensions({ service: false });
    expect(await ext.callExtensionRoute('late-route', '')).toEqual({ status: 200, data: { late: true } });
  }, 60000);
});

describe('cache pruning', () => {
  it('drops what the loaded version does not use once a week old, at the end of the boot', async () => {
    const dir = path.join(process.env.HOOKED_DATA_DIR, 'extension-cache', 'slotted');
    const old = path.join(dir, 'deadbeefdeadbeef');
    const recent = path.join(dir, 'cafecafecafecafe');
    const stale = path.join(dir, 'deadbeefdeadbeef.tmp-1');
    for (const d of [old, recent, stale]) fs.mkdirSync(d, { recursive: true });
    const weekAgo = new Date(Date.now() - 8 * 24 * 3600_000);
    for (const d of [old, stale]) fs.utimesSync(d, weekAgo, weekAgo);
    for (const name of fs.readdirSync(dir)) if (![old, recent, stale].includes(path.join(dir, name))) fs.utimesSync(path.join(dir, name), weekAgo, weekAgo);
    await ext.bootExtensions({ service: false });
    const e = ext.listExtensions().extensions.find((x) => x.id === 'slotted');
    const left = fs.readdirSync(dir);
    expect(left).toContain(e.hash);
    expect(left).toContain(e.pageModule.split('/')[3]);
    expect(left).toContain('cafecafecafecafe');
    expect(left).not.toContain('deadbeefdeadbeef');
    expect(left).not.toContain('deadbeefdeadbeef.tmp-1');
    expect(fs.existsSync(extensionPageFile(e.pageModule.slice('/_ext/'.length)))).toBe(true);
  }, 60000);
});

describe('SDK plugins (lifecycle plugins)', () => {
  it('adds the plugins of an active extension to driven sessions, and drops them once it is off', async () => {
    const { extensionPlugins } = await import('../server/agentExtensions.js');
    place('plugged', {
      'extension.json': { id: 'plugged', label: 'Plugged', api: 1 },
      'server/index.js': "export default { plugins: (ctx) => [{ type: 'local', path: ctx.hookedDir + '/plugged-lib' }] };",
    });
    await ext.reloadExtension('plugged');
    const mine = () => extensionPlugins().filter((p) => p.path.endsWith('/plugged-lib'));
    expect(mine()).toEqual([{ type: 'local', path: path.join(process.env.HOOKED_DATA_DIR, 'plugged-lib') }]);
    writeSettings({ extensions: { plugged: false } });
    ext.applyExtensionSettings();
    expect(mine()).toEqual([]);
    writeSettings({ extensions: { plugged: true } });
    ext.applyExtensionSettings();
    expect(mine()).toHaveLength(1);
  }, 60000);
});

describe('ctx.openWindow', () => {
  it('broadcasts the props, also at the top level for the apps that read a Grafana view there', async () => {
    const { addClient } = await import('../src/lib/server/live.js');
    const { buildContext } = await import('../server/ext/context.js');
    const seen = [];
    const drop = addClient({ send: (b) => { seen.push(new TextDecoder().decode(b)); return true; } });
    try {
      buildContext({ id: 'grafana', service: false, settings: () => ({}) }).openWindow({ spec: { query: 'up' } }, { session: 's1' });
    } finally { drop(); }
    const msg = seen.find((m) => m.startsWith('event: extensionWindow'));
    const data = JSON.parse(msg.split('\ndata: ')[1]);
    expect(data).toEqual({ spec: { query: 'up' }, extension: 'grafana', props: { spec: { query: 'up' } }, session: 's1' });
  });
});
