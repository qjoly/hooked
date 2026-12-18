/*
 * The extension registry at runtime (server/extensions.js): the fixture `hello` (no page) is
 * installed from a local git repo into a temporary HOOKED_EXTENSIONS_DIR, loaded into a running
 * registry, updated and removed, with no restart. Also the manifest / import checks, the route
 * dispatcher, the settings an extension declares (settings.json) and the names of `ctx`.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-ext-'));
const DATA = path.join(TMP, 'data');
const INSTALLED = path.join(TMP, 'installed');
const BUNDLED = path.join(TMP, 'bundled');
const REPO = path.join(TMP, 'repo');
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'extensions', 'hello');
process.env.HOOKED_DATA_DIR = DATA;
process.env.HOOKED_EXTENSIONS_DIR = INSTALLED;
process.env.HOOKED_BUNDLED_EXTENSIONS_DIR = BUNDLED;
for (const d of [DATA, INSTALLED, BUNDLED]) fs.mkdirSync(d, { recursive: true });

const ext = await import('../server/extensions.js');
const { emitExtensionEvent } = await import('../server/extensionEvents.js');
const { writeSettings, readSettings } = await import('../server/settings.js');
const probe = () => globalThis[Symbol.for('hooked.test.hello')] || {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (...args) => execFileSync('git', args, { cwd: REPO, stdio: 'pipe' }).toString().trim();
const call = (id, rest, method = 'GET', body) => ext.dispatchExtensionRoute(id, rest, new Request(`http://x/api/${id}/${rest}`, { method, body: body && JSON.stringify(body) }));

// What the launcher's Fetch + Place steps do: clone the ref, copy the extension next to the live one, swap.
function installFromGit(id) {
  const clone = path.join(TMP, 'clone-' + Date.now());
  execFileSync('git', ['clone', '--quiet', '--depth', '1', 'file://' + REPO, clone]);
  const next = path.join(INSTALLED, id + '.next');
  fs.cpSync(clone, next, { recursive: true, filter: (src) => !src.includes(`${path.sep}.git`) });
  fs.writeFileSync(path.join(next, '.origin.json'), JSON.stringify({ repo: REPO, ref: 'main', path: '.', commit: git('rev-parse', 'HEAD') }));
  const live = path.join(INSTALLED, id);
  if (fs.existsSync(live)) fs.renameSync(live, live + '.prev');
  fs.renameSync(next, live);
  fs.rmSync(live + '.prev', { recursive: true, force: true });
}

beforeAll(async () => {
  fs.cpSync(FIXTURE, REPO, { recursive: true });
  execFileSync('git', ['init', '--quiet', '-b', 'main'], { cwd: REPO });
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'hello v1');
  await ext.bootExtensions({ service: true });
});
afterAll(async () => {
  fs.rmSync(path.join(INSTALLED, 'hello'), { recursive: true, force: true });
  await ext.reloadExtension('hello');
  fs.rmSync(TMP, { recursive: true, force: true });
});

describe('installing, updating and removing an extension without a restart', () => {
  it('starts empty, and lists a folder placed by hand as pending', async () => {
    expect(ext.listExtensions().extensions).toEqual([]);
    fs.mkdirSync(path.join(INSTALLED, 'hello'));
    fs.writeFileSync(path.join(INSTALLED, 'hello', 'extension.json'), '{}');
    expect(ext.listExtensions().pending).toEqual([expect.objectContaining({ id: 'hello', state: 'on disk, not loaded yet' })]);
    fs.rmSync(path.join(INSTALLED, 'hello'), { recursive: true });
  });

  it('installs from git and registers every contribution', async () => {
    installFromGit('hello');
    expect(await ext.reloadExtension('hello')).toEqual({ id: 'hello', state: 'loaded' });
    const [hello] = ext.listExtensions().extensions;
    expect(hello).toMatchObject({
      id: 'hello', source: 'installed', active: true, errors: [], tools: ['hello_count'], page: null,
      sessionMenu: [expect.objectContaining({ id: 'say-hello', post: 'say-hello' })],
      settings: [expect.objectContaining({ key: 'hello.loud', type: 'bool' }), expect.objectContaining({ key: 'hello.name', type: 'string' })],
      origin: expect.objectContaining({ commit: expect.stringMatching(/^[0-9a-f]{40}$/) }),
    });
    expect(ext.extensionToolFiles()).toEqual([{ id: 'hello', order: 1000, file: expect.stringContaining(path.join('extension-cache', 'hello')) }]);

    emitExtensionEvent('turn:end', { sessionId: 's1' });
    emitExtensionEvent('turn:end', { sessionId: 's1' });
    await sleep(10);
    expect(await (await call('hello', 'count')).json()).toMatchObject({ turns: 2, version: 1 });

    expect(await (await call('hello', 'say-hello', 'POST')).json()).toEqual({ flash: 'Hello, world!' });
    expect(readSettings().hello).toEqual({ loud: false, name: 'world' });
    expect(ext.saveExtensionSettings('hello', { 'hello.loud': 'yes' })).toEqual({ errors: { 'hello.loud': 'must be true or false' } });
    expect(ext.saveExtensionSettings('hello', { 'hello.loud': true, 'hello.name': 'hooked', bogus: 1 })).toEqual({ values: { 'hello.loud': true, 'hello.name': 'hooked' } });
    // In hooked's settings.json, where the desktop and Android apps read settings.
    expect(readSettings().hello).toEqual({ loud: true, name: 'hooked' });
    expect(readSettings()).not.toHaveProperty('bogus');
    expect(await (await call('hello', 'say-hello', 'POST')).json()).toEqual({ flash: 'HELLO, HOOKED!' });

    await sleep(80);
    expect(probe()[1]).toBeGreaterThan(0);
  });

  it('an update stops the old instance (its timer included) and starts the new one', async () => {
    const stateFile = path.join(REPO, 'server', 'state.js');
    fs.writeFileSync(stateFile, fs.readFileSync(stateFile, 'utf8').replace('VERSION = 1', 'VERSION = 2'));
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-am', 'hello v2');
    installFromGit('hello');
    expect(ext.listExtensions().pending).toEqual([expect.objectContaining({ id: 'hello', state: 'changed on disk, not reloaded yet' })]);

    expect(await ext.reloadExtension('hello')).toEqual({ id: 'hello', state: 'loaded' });
    const v1 = probe()[1];
    await sleep(80);
    expect(probe()[1]).toBe(v1);
    expect(probe()[2]).toBeGreaterThan(0);
    // The relative import changed too: the whole module graph is the new version's.
    expect(await (await call('hello', 'count')).json()).toMatchObject({ turns: 0, version: 2 });
    expect(await ext.reloadExtension('hello')).toEqual({ id: 'hello', state: 'unchanged' });
  });

  it('switching off gates the routes and stops the lifecycle, switching on starts it again', async () => {
    ext.applyExtensionSettings(writeSettings({ extensions: { hello: false } }));
    expect(readSettings().modules.hello).toBe(false); // mirrored for Android
    // Off, its keys leave the settings but stay on disk, and a write cannot touch them.
    const { SETTINGS_FILE } = await import('../server/settings.js');
    const disk = () => JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    expect(readSettings()).not.toHaveProperty('hello');
    expect(writeSettings({ hello: { loud: false, name: 'lost' }, speechLang: 'en-US' })).not.toHaveProperty('hello');
    expect(disk().hello).toEqual({ loud: true, name: 'hooked' });
    const r = await call('hello', 'count');
    expect(r.status).toBe(404);
    expect(await r.json()).toMatchObject({ code: 'extension_off' });
    const v2 = probe()[2];
    await sleep(60);
    expect(probe()[2]).toBe(v2);
    ext.applyExtensionSettings(writeSettings({ modules: { hello: true } }));
    expect(ext.listExtensions().extensions[0]).toMatchObject({ enabled: true, active: true });
    expect(readSettings().hello).toEqual({ loud: true, name: 'hooked' });
    expect((await call('hello', 'count')).status).toBe(200);
  });

  it('uninstalling removes everything it registered and keeps its settings', async () => {
    fs.rmSync(path.join(INSTALLED, 'hello'), { recursive: true });
    expect(await ext.reloadExtension('hello')).toEqual({ id: 'hello', state: 'removed' });
    const v2 = probe()[2];
    await sleep(60);
    expect(probe()[2]).toBe(v2);
    expect(ext.listExtensions().extensions).toEqual([]);
    expect(await call('hello', 'count')).toBeNull();
    expect(ext.extensionToolFiles()).toEqual([]);
    expect(readSettings()).not.toHaveProperty('hello');
    writeSettings({ speechLang: 'fr-FR' });
    const { SETTINGS_FILE } = await import('../server/settings.js');
    expect(JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')).hello).toEqual({ loud: true, name: 'hooked' });
  });

  it('reinstalling the same version starts from a fresh module state', async () => {
    installFromGit('hello');
    await ext.reloadExtension('hello');
    emitExtensionEvent('turn:end', { sessionId: 's1' });
    await sleep(10);
    expect(await (await call('hello', 'count')).json()).toMatchObject({ turns: 1, version: 2 });
    fs.rmSync(path.join(INSTALLED, 'hello'), { recursive: true });
    await ext.reloadExtension('hello');
    installFromGit('hello');
    expect(await ext.reloadExtension('hello')).toEqual({ id: 'hello', state: 'loaded' });
    expect(await (await call('hello', 'count')).json()).toMatchObject({ turns: 0, version: 2 });
    fs.rmSync(path.join(INSTALLED, 'hello'), { recursive: true });
    await ext.reloadExtension('hello');
  });
});

describe('what the registry refuses', () => {
  const place = (id, files) => {
    const dir = path.join(INSTALLED, id);
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), typeof content === 'string' ? content : JSON.stringify(content));
    }
    return dir;
  };
  const manifest = (id, extra = {}) => ({ id, label: id, api: 1, ...extra });
  const rejection = (id) => ext.listExtensions().rejected.find((r) => r.id === id)?.error;

  it.each([
    ['bad-api', { 'extension.json': manifest('bad-api', { api: 2 }) }, 'api 2, hooked offers 1'],
    ['bad-page', { 'extension.json': manifest('bad-page', { page: { key: 'settings' } }) }, 'is a core page'],
    ['bad-id', { 'extension.json': manifest('other') }, 'differs from its folder'],
    ['bad-import', { 'extension.json': manifest('bad-import'), 'server/index.js': "import x from '#server/agent.js';" }, 'import not allowed (#server/agent.js)'],
    ['bad-escape', { 'extension.json': manifest('bad-escape'), 'api.js': "import x from '../../secret.js';" }, 'leaves the extension folder'],
    ['bad-npm', { 'extension.json': manifest('bad-npm'), 'tools.cjs': "require('lodash')" }, 'import not allowed (lodash)'],
    ['bad-new', { 'extension.json': manifest('bad-new', { page: { key: 'new' } }) }, 'page.key "new" is a core page'],
    ['bad-select', { 'extension.json': manifest('bad-select'), 'settings.json': { 'badSelect.k': { label: 'K', type: 'select', options: [{ value: 5, label: 'five' }], default: 5 } } }, 'select options need text values'],
    ['old-settings', { 'extension.json': manifest('old-settings', { contributes: { settings: [{ key: 'k', label: 'K', type: 'bool' }] } }) }, 'contributes.settings is gone'],
    ['bad-default', { 'extension.json': manifest('bad-default'), 'settings.json': { 'badDefault.n': { type: 'integer', min: 1, default: 0 } } }, 'default must be at least 1'],
    ['no-default', { 'extension.json': manifest('no-default'), 'settings.json': { 'noDefault.s': { type: 'string' } } }, 'default missing'],
    ['bad-format', { 'extension.json': manifest('bad-format'), 'settings.json': { 'badFormat.s': { type: 'string', format: 'email', default: '' } } }, 'format must be one of'],
    ['bad-key', { 'extension.json': manifest('bad-key'), 'settings.json': { 'a.b.c': { type: 'bool', default: true } } }, 'is not a setting key'],
    ['core-key', { 'extension.json': manifest('core-key'), 'settings.json': { speechLang: { type: 'string', default: 'x' } } }, `setting "speechLang" is one of hooked's`],
    ['core-sub-key', { 'extension.json': manifest('core-sub-key'), 'settings.json': { 'worktrees.location': { type: 'string', default: '' } } }, `setting "worktrees.location" is one of hooked's`],
    ['core-map', { 'extension.json': manifest('core-map'), 'settings.json': { 'providers.x': { type: 'string', default: '' } } }, `hooked's "providers" takes no extension key`],
    ['form-tuple', { 'extension.json': manifest('form-tuple'), 'settings.json': { 'formTuple.t': { type: 'tuple', label: 'T', items: [{ type: 'bool' }], default: [true] } } }, 'has no automatic form'],
    ['bad-tool', { 'extension.json': manifest('bad-tool'), 'tools.cjs': "module.exports = () => ({ tools: [{ name: 'list_sessions', description: 'x', inputSchema: { type: 'object' } }] });" }, 'tool "list_sessions" is already provided by hooked'],
    ['bad-section', { 'extension.json': manifest('bad-section', { contributes: { settingsSection: { order: 1 } } }) }, 'settingsSection needs a title'],
    ['bad-claude', { 'extension.json': manifest('bad-claude', { claudeAccount: 'yes' }) }, 'claudeAccount must be true or false'],
    ['bad-capability', { 'extension.json': manifest('bad-capability', { requiresCapability: 'claude' }) }, 'requiresCapability must name a provider capability'],
    ['bad-lens', { 'extension.json': manifest('bad-lens', { contributes: { lens: { key: 'review', label: 'R' } } }) }, 'is a core lens'],
    ['bad-kbd', { 'extension.json': manifest('bad-kbd', { contributes: { lens: { key: 'x-ray', label: 'X', kbd: '3' } } }) }, 'is taken or not a digit'],
    ['bad-lens-items', { 'extension.json': manifest('bad-lens-items', { contributes: { lens: { key: 'x-ray', label: 'X', items: '../up' } } }) }, 'lens.items must name a route of the extension'],
    ['url-lens-items', { 'extension.json': manifest('url-lens-items', { contributes: { lens: { key: 'x-ray', label: 'X', items: 'http://x/items' } } }) }, 'lens.items must name a route of the extension'],
    ['chip-no-window', { 'extension.json': manifest('chip-no-window', { contributes: { toolChip: [{ match: 'x$', label: 'V' }] } }) }, 'contributes.window is missing'],
    ['bad-chip', { 'extension.json': manifest('bad-chip', { contributes: { window: {}, toolChip: [{ match: '(', label: 'V' }] } }) }, 'not a regular expression'],
    ['bad-block', { 'extension.json': manifest('bad-block', { contributes: { window: {}, codeBlock: [{ lang: 'sql', label: 'V', needsMeta: '[' }] } }) }, 'not a regular expression'],
    ['bad-filter', { 'extension.json': manifest('bad-filter', { contributes: { reviewFilter: [{ id: 'tests', label: 'T', match: ['ok$', '('] }] } }) }, 'reviewFilter tests: not a regular expression'],
    ['js-only-filter', { 'extension.json': manifest('js-only-filter', { contributes: { reviewFilter: [{ id: 'tests', label: 'T', match: ['spec(?!s)'] }] } }) }, 'reviewFilter tests: no lookaround'],
    ['backref-filter', { 'extension.json': manifest('backref-filter', { contributes: { reviewFilter: [{ id: 'tests', label: 'T', match: '(a)\\1' }] } }) }, 'reviewFilter tests: no lookaround'],
    ['no-filter-match', { 'extension.json': manifest('no-filter-match', { contributes: { reviewFilter: [{ id: 'tests', label: 'T' }] } }) }, 'reviewFilter tests: match must be'],
    ['no-filter-id', { 'extension.json': manifest('no-filter-id', { contributes: { reviewFilter: [{ label: 'T', match: 'x' }] } }) }, 'a reviewFilter entry needs an id and a label'],
    ['bad-when', { 'extension.json': manifest('bad-when', { toolsWhen: 'a b' }) }, 'toolsWhen must name a setting'],
    ['bad-tags', { 'extension.json': manifest('bad-tags', { contributes: { tags: ['Not A Tag'] } }) }, 'tags must be a list of tag names'],
    ['hidden-import', { 'extension.json': manifest('hidden-import'), 'server/index.js': "const r = /^[\"']/; import x from '#server/agent.js';" }, 'import not allowed (#server/agent.js)'],
    ['return-regex', { 'extension.json': manifest('return-regex'), 'server/index.js': "function f(x) { return /'/.test(x); }\nimport y from '#server/agent.js';" }, 'import not allowed (#server/agent.js)'],
    ['typeof-regex', { 'extension.json': manifest('typeof-regex'), 'server/index.js': "const t = typeof /\"/;\nimport y from '#server/agent.js';" }, 'import not allowed (#server/agent.js)'],
  ])('%s', async (id, files, error) => {
    place(id, files);
    expect(await ext.reloadExtension(id)).toEqual({ id, state: 'rejected' });
    expect(rejection(id)).toContain(error);
    fs.rmSync(path.join(INSTALLED, id), { recursive: true });
    await ext.reloadExtension(id);
    expect(rejection(id)).toBeUndefined();
  });

  it('a lifecycle that throws is reported, and the others keep running', async () => {
    place('boom', { 'extension.json': manifest('boom'), 'server/index.js': 'export default { start() { throw new Error("kaboom"); } };' });
    await ext.reloadExtension('boom');
    expect(ext.listExtensions().extensions.find((e) => e.id === 'boom')).toMatchObject({ active: false, errors: ['start: kaboom'] });
    fs.rmSync(path.join(INSTALLED, 'boom'), { recursive: true });
    await ext.reloadExtension('boom');
  });

  it('an error is listed once, and a throwing available() only means unavailable', async () => {
    place('flaky', {
      'extension.json': manifest('flaky'),
      'settings.json': { 'flaky.n': { type: 'number', label: 'N', default: 0 } },
      'server/index.js': 'export default { applySettings() { throw new Error("bad"); } };',
    });
    await ext.reloadExtension('flaky');
    ext.saveExtensionSettings('flaky', { 'flaky.n': 1 });
    ext.saveExtensionSettings('flaky', { 'flaky.n': 2 });
    expect(ext.listExtensions().extensions.find((e) => e.id === 'flaky').errors).toEqual(['applySettings: bad']);
    place('flaky', { 'extension.json': manifest('flaky'), 'server/index.js': 'export default { available() { throw new Error("nope"); } };' });
    await ext.reloadExtension('flaky');
    ext.listExtensions();
    expect(ext.listExtensions().extensions.find((e) => e.id === 'flaky')).toMatchObject({ available: false, errors: [] });
    fs.rmSync(path.join(INSTALLED, 'flaky'), { recursive: true });
    await ext.reloadExtension('flaky');
  });

  it('two extensions cannot share a page key or a tool name', async () => {
    const tool = (name) => `module.exports = () => ({ tools: [{ name: '${name}', description: 'x', inputSchema: { type: 'object' } }] });`;
    place('pg-a', { 'extension.json': manifest('pg-a', { page: { key: 'thing' } }), 'tools.cjs': tool('do_thing') });
    place('pg-b', { 'extension.json': manifest('pg-b', { page: { key: 'thing' } }) });
    place('pg-c', { 'extension.json': manifest('pg-c'), 'tools.cjs': tool('do_thing') });
    expect(await ext.reloadExtension('pg-a')).toEqual({ id: 'pg-a', state: 'loaded' });
    expect(await ext.reloadExtension('pg-b')).toEqual({ id: 'pg-b', state: 'rejected' });
    expect(rejection('pg-b')).toBe('page.key "thing" is already used by pg-a');
    expect(await ext.reloadExtension('pg-c')).toEqual({ id: 'pg-c', state: 'rejected' });
    expect(rejection('pg-c')).toBe('tool "do_thing" is already provided by pg-a');
    for (const id of ['pg-a', 'pg-b', 'pg-c']) { fs.rmSync(path.join(INSTALLED, id), { recursive: true }); await ext.reloadExtension(id); }
  }, 30000);

  it('a tool name is checked against what the others declare now, not when they loaded', async () => {
    // Like the hub and node extensions: each declares the shared tool only while a setting says so.
    const swap = (me) => `module.exports = () => ({ tools: globalThis.__hookedToolOwner === '${me}' ? [{ name: 'list_things', description: 'x', inputSchema: { type: 'object' } }] : [] });`;
    globalThis.__hookedToolOwner = 'sw-a';
    place('sw-a', { 'extension.json': manifest('sw-a'), 'tools.cjs': swap('sw-a') });
    place('sw-b', { 'extension.json': manifest('sw-b'), 'tools.cjs': swap('sw-b') });
    expect(await ext.reloadExtension('sw-a')).toEqual({ id: 'sw-a', state: 'loaded' });
    expect(await ext.reloadExtension('sw-b')).toEqual({ id: 'sw-b', state: 'loaded' });
    // The setting moves the tool to sw-b, which reloads: sw-a's names from its load are stale.
    globalThis.__hookedToolOwner = 'sw-b';
    fs.appendFileSync(path.join(INSTALLED, 'sw-b', 'tools.cjs'), '\n// changed\n');
    expect(await ext.reloadExtension('sw-b')).toEqual({ id: 'sw-b', state: 'loaded' });
    delete globalThis.__hookedToolOwner;
    for (const id of ['sw-a', 'sw-b']) { fs.rmSync(path.join(INSTALLED, id), { recursive: true }); await ext.reloadExtension(id); }
  }, 30000);

  it('two extensions cannot declare overlapping settings, and a rejected one owns none', async () => {
    place('set-a', { 'extension.json': manifest('set-a'), 'settings.json': { shared: { type: 'object', properties: { x: { type: 'bool', default: true } } } } });
    place('set-b', { 'extension.json': manifest('set-b'), 'settings.json': { 'shared.y': { type: 'bool', default: true } } });
    expect(await ext.reloadExtension('set-a')).toEqual({ id: 'set-a', state: 'loaded' });
    expect(await ext.reloadExtension('set-b')).toEqual({ id: 'set-b', state: 'rejected' });
    expect(rejection('set-b')).toBe('setting "shared.y" overlaps "shared" of set-a');
    expect(readSettings().shared).toEqual({ x: true });
    for (const id of ['set-a', 'set-b']) { fs.rmSync(path.join(INSTALLED, id), { recursive: true }); await ext.reloadExtension(id); }
    expect(readSettings()).not.toHaveProperty('shared');
  });

  it('an extension writes only the keys it declares, and its applySettings follows any write', async () => {
    place('writer', {
      'extension.json': manifest('writer'),
      'settings.json': { 'writer.n': { type: 'integer', min: 0, max: 9, default: 1 }, 'worktrees.writerFlag': { type: 'bool', default: false } },
      'server/index.js': 'export const seen = []; export default { start(ctx) { globalThis.__writerCtx = ctx; }, applySettings(v) { (globalThis.__writerSeen ??= []).push(v); } };',
    });
    await ext.reloadExtension('writer');
    const ctx = globalThis.__writerCtx;
    expect(ctx.settings()).toEqual({ 'writer.n': 1, 'worktrees.writerFlag': false });
    expect(() => ctx.writeHookedSettings({ speechLang: 'en-US' })).toThrow('does not declare the setting speechLang');
    ctx.writeHookedSettings({ 'writer.n': 5, 'worktrees.writerFlag': true });
    expect(readSettings().writer).toEqual({ n: 5 });
    expect(readSettings().worktrees).toMatchObject({ location: '', writerFlag: true });
    // An invalid value falls back to the default, as POST /api/settings does.
    ctx.writeHookedSettings({ 'writer.n': 42 });
    expect(ctx.settings()['writer.n']).toBe(1);
    // A core client that patches `worktrees` without the extension's key does not reset it.
    writeSettings({ worktrees: { location: '/wt', autoName: true, nameInstructions: '' } });
    expect(readSettings().worktrees).toMatchObject({ location: '/wt', writerFlag: true });
    writeSettings({ speechLang: 'fr-FR' });
    expect(globalThis.__writerSeen).toEqual([
      { 'writer.n': 5, 'worktrees.writerFlag': true },
      { 'writer.n': 1, 'worktrees.writerFlag': true },
    ]);
    fs.rmSync(path.join(INSTALLED, 'writer'), { recursive: true });
    await ext.reloadExtension('writer');
    expect(readSettings().worktrees).not.toHaveProperty('writerFlag');
    writeSettings({ worktrees: { location: '', autoName: true, nameInstructions: '' } });
    const { SETTINGS_FILE } = await import('../server/settings.js');
    expect(JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')).worktrees).toMatchObject({ location: '', writerFlag: true });
  });

  it('a rejected install keeps its origin, so it can be updated', async () => {
    place('bad-origin', { 'extension.json': manifest('bad-origin', { api: 2 }), '.origin.json': { repo: 'https://x/y.git', ref: 'main', path: '.', commit: 'abc' } });
    await ext.reloadExtension('bad-origin');
    expect(ext.listExtensions().rejected.find((r) => r.id === 'bad-origin')).toMatchObject({ origin: { repo: 'https://x/y.git', commit: 'abc' } });
    fs.rmSync(path.join(INSTALLED, 'bad-origin'), { recursive: true });
    await ext.reloadExtension('bad-origin');
  });

  it('a handler that throws answers 500, an unknown route 404, a missing method 405', async () => {
    place('routes', { 'extension.json': manifest('routes'), 'api.js': 'export default () => ({ a: { GET() { throw new Error("nope"); } } });' });
    await ext.reloadExtension('routes');
    expect((await call('routes', 'a')).status).toBe(500);
    expect((await call('routes', 'b')).status).toBe(404);
    expect((await call('routes', 'a', 'POST')).status).toBe(405);
    fs.rmSync(path.join(INSTALLED, 'routes'), { recursive: true });
    await ext.reloadExtension('routes');
  });

  it('a bundled extension wins over an installed one with the same id', async () => {
    fs.mkdirSync(path.join(BUNDLED, 'twin'), { recursive: true });
    fs.writeFileSync(path.join(BUNDLED, 'twin', 'extension.json'), JSON.stringify(manifest('twin')));
    place('twin', { 'extension.json': manifest('twin') });
    await ext.reloadExtension('twin');
    expect(ext.listExtensions().extensions.find((e) => e.id === 'twin')).toMatchObject({ source: 'bundled' });
    expect(rejection('twin')).toContain('duplicate id');
    fs.rmSync(path.join(BUNDLED, 'twin'), { recursive: true });
    fs.rmSync(path.join(INSTALLED, 'twin'), { recursive: true });
    await ext.reloadExtension('twin');
  });
});

describe('settings migration', () => {
  it('a settings file from before extensions keeps its switches, and Android still reads modules', async () => {
    const { SETTINGS_FILE } = await import('../server/settings.js');
    const before = fs.readFileSync(SETTINGS_FILE, 'utf8');
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ modules: { github: false, cron: true, 'Bad Id': false } }));
    expect(readSettings()).toMatchObject({ extensions: { github: false, cron: true }, modules: { github: false, cron: true } });
    expect(readSettings().extensions).not.toHaveProperty('Bad Id');
    // The dashboard writes `extensions`, which wins over a stale `modules` in the same patch.
    expect(writeSettings({ modules: { github: false }, extensions: { github: true } }).extensions.github).toBe(true);
    fs.writeFileSync(SETTINGS_FILE, before);
  });
});

describe('facades (EXTENSION_API 1)', () => {
  it('ctx', async () => {
    const { buildContext, EXTENSION_API } = await import('../server/ext/context.js');
    expect(EXTENSION_API).toBe(1);
    expect(Object.keys(buildContext({ id: 'x', service: false, settings: () => ({}) })).sort()).toEqual([
      'DIGEST_PROMPT_PREFIX', 'LAUNCH_PERMISSION_MODES', 'accountLimit', 'agentAlive', 'agentBusy',
      'agentLastProse', 'agentPendingAsk', 'agentSession', 'agentTranscriptPath', 'api',
      'attachWorktreeSession', 'autoNameBranch', 'broadcast', 'buildConversation', 'buildStats',
      'createWorktree', 'currentUtilization', 'dataDir', 'deliverReply', 'engineForSession', 'engineOf',
      'err400', 'extensionActive', 'fail', 'findGitConfig', 'findSessionAny', 'ghGraphql', 'ghRest',
      'ghViewMany', 'gitRoot', 'headChecks', 'home', 'hookedDir', 'hookedSettings', 'id', 'interruptSession',
      'isInsidePath', 'isValidModelArg', 'json', 'killSession', 'launchSession', 'liveSessionCwds',
      'liveSessionIds', 'log', 'loginEnv', 'modelJson', 'objFromBraces', 'ok', 'oneShot', 'openWindow', 'parseItemUrl',
      'piAgentDir', 'projectsDir', 'readJson', 'readSessionMeta', 'readTags', 'readWorktreeRegistry',
      'removeWorktree', 'renameGroup', 'reservedTags', 'resolveClaudeBin', 'resultEnvelope', 'runClaude',
      'runPiHeadless', 'scanAllSessions', 'service', 'sessionCapabilities', 'sessionIdForLaunchKey', 'sessionTranscriptPath',
      'setSessionMeta', 'setTags', 'settings', 'sideFork', 'skillRoots', 'sweepStaleTmpPacks', 'toPromise', 'worktreeOf',
      'writeHookedSettings',
      // multiple machines (the hub and node extensions)
      'DROP_REQUEST_HEADERS', 'DROP_RESPONSE_HEADERS', 'MACHINE_PRIVATE_PATH', 'authMode', 'createAttemptLimiter', 'createCodeStore', 'forwardRequestHeaders',
      'hookedVersion', 'internalToken', 'isOwner', 'listSessionSources', 'notifySourceTick', 'port', 'principalOf',
      'publicOrigin', 'registerSessionSource', 'registerTokenVerifier', 'relayResponse', 'requestAddress',
      'requestRateKey', 'unregisterSessionSource', 'unregisterTokenVerifier',
    ].sort());
  });

  it('the registry names survive the server barrel', async () => {
    const core = await import('../src/lib/server/core.js');
    for (const n of ['bootExtensions', 'reloadExtension', 'applyExtensionSettings', 'listExtensions', 'extensionAvailability', 'extensionEnabled', 'enabledExtensionIds', 'emitExtensionEvent', 'dispatchExtensionRoute', 'sessionToolFiles', 'extensionLabel', 'getExtensionSettings', 'saveExtensionSettings']) {
      expect(typeof core[n], n).toBe('function');
    }
  });
});
