/*
 * Engine hooks that replaced provider-id tests in shared code: the default provider, the flags of
 * the provider list, the MCP lens (`mcp` hook, /api/mcp) and the skill folders (`skillRoots`).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-generic-engines-'));
process.env.HOOKED_DATA_DIR = path.join(TMP, 'data');
process.env.HOOKED_AGENT_SESSIONS_DIR = path.join(TMP, 'journals');
process.env.PI_CODING_AGENT_DIR = path.join(TMP, 'pi-agent');
process.env.HOOKED_PI_BIN = path.join(TMP, 'no-pi');
process.env.HOOKED_NO_RESUME = '1';
fs.mkdirSync(process.env.HOOKED_DATA_DIR, { recursive: true });
const CWD = path.join(TMP, 'project');
fs.mkdirSync(CWD, { recursive: true });

let reg, settings, route;
const write = (providers, extra = {}) => settings.writeSettings({ providers, defaultProvider: '', ...extra });
const PROVIDERS = {
  claude: 'on',
  pi: 'on',
  mistral: { engine: 'pi', label: 'Mistral', models: ['mistral/*'], enabled: 'on' },
  vibe: { engine: 'acp', label: 'Vibe', command: process.execPath, enabled: 'on', skillDirs: ['~/.vibe/skills', '.vibe/skills', '../escape'] },
  gemini: { engine: 'acp', label: 'Gemini', command: process.execPath, enabled: 'on' },
};

beforeAll(async () => {
  settings = await import('../server/settings.js');
  reg = await import('../server/providers.js');
  route = await import('../src/routes/api/mcp/+server.js');
  write(PROVIDERS);
});
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

describe('default provider', () => {
  it('is Claude while it is enabled, the first usable provider otherwise', () => {
    expect(reg.defaultProviderId()).toBe('claude');
    write({ ...PROVIDERS, claude: 'off' });
    expect(reg.defaultProviderId()).toBe('pi');
    write({ ...PROVIDERS, claude: 'off', pi: 'off', mistral: { ...PROVIDERS.mistral, enabled: 'off' } });
    expect(reg.defaultProviderId()).toBe('vibe');
  });

  it('follows the setting when that provider is usable', () => {
    write(PROVIDERS, { defaultProvider: 'gemini' });
    expect(reg.defaultProviderId()).toBe('gemini');
    write({ ...PROVIDERS, gemini: { ...PROVIDERS.gemini, enabled: 'off' } }, { defaultProvider: 'gemini' });
    expect(reg.defaultProviderId()).toBe('claude');
    write(PROVIDERS);
  });
});

describe('sessionCapabilities', () => {
  it('reads the session\'s provider, else its engine (Artifacts asks it for `artifacts`)', () => {
    expect(reg.sessionCapabilities({ provider: 'claude' }).artifacts).toBe(true);
    expect(reg.sessionCapabilities({}).artifacts).toBe(true); // records from before providers: Claude Code
    expect(reg.sessionCapabilities({ provider: 'mistral' }).artifacts).toBe(false);
    expect(reg.sessionCapabilities({ provider: 'vibe' }).artifacts).toBe(false);
    expect(reg.sessionCapabilities({ provider: 'gone', engine: 'pi' }).artifacts).toBe(false);
    write({ ...PROVIDERS, claude: { enabled: 'on', capabilities: { artifacts: false } } });
    expect(reg.sessionCapabilities({ provider: 'claude' }).artifacts).toBe(false);
    write(PROVIDERS);
  });
});

describe('provider list', () => {
  it('flags the default, the legacy provider and the hide list of each engine', () => {
    write(PROVIDERS, { defaultProvider: 'mistral' });
    const list = Object.fromEntries(reg.providerList().map((p) => [p.id, p]));
    expect(list.mistral).toMatchObject({ isDefault: true, legacy: false, hiddenModelsSetting: 'hiddenPiModels', mcpKind: 'pi' });
    expect(list.claude).toMatchObject({ isDefault: false, legacy: true, settingsDefaults: true, hiddenModelsSetting: 'hiddenModels', mcpKind: 'claude' });
    expect(list.vibe).toMatchObject({ settingsDefaults: false, hiddenModelsSetting: null, mcp: null });
    // the MCP lens each engine describes
    expect(list.pi.mcp).toMatchObject({ editable: true, loginOpensBrowser: true });
    expect(list.pi.mcp.scopes.map((s) => s.id)).toEqual(['project', 'user']);
    expect(list.claude.mcp).toMatchObject({ editable: false, scopes: [], legacyMigrate: null });
    // skills only for an ACP provider that names its folders
    expect(list.vibe.capabilities.skills).toBe(true);
    expect(list.gemini.capabilities.skills).toBe(false);
    write(PROVIDERS);
  });

  it('keeps only safe skill folders', () => {
    expect(reg.getProvider('vibe').skillDirs).toEqual(['~/.vibe/skills', '.vibe/skills']);
  });
});

describe('skill folders', () => {
  it('come from the engine of each provider', () => {
    const pi = reg.skillRootsFor('pi', [CWD]);
    expect(pi.plugins).toBe(false);
    expect(pi.roots).toContainEqual({ root: path.join(CWD, '.pi', 'skills'), source: 'project', project: CWD, provider: 'pi' });
    expect(pi.roots).toContainEqual({ root: path.join(process.env.PI_CODING_AGENT_DIR, 'skills'), source: 'user', provider: 'pi' });
    const vibe = reg.skillRootsFor('vibe', [CWD]).roots;
    expect(vibe).toEqual([
      { root: path.join(os.homedir(), '.vibe', 'skills'), source: 'user', provider: 'vibe' },
      { root: path.join(CWD, '.vibe', 'skills'), source: 'project', project: CWD, provider: 'vibe' },
    ]);
    expect(reg.skillRootsFor('gemini', [CWD]).roots).toEqual([]);
  });

  it('mean Claude Code without a provider, and list a folder once for all', () => {
    const none = reg.skillRootsFor(undefined, [CWD]);
    expect(none.plugins).toBe(true);
    expect(none.roots).toContainEqual({ root: path.join(CWD, '.claude', 'skills'), source: 'project', project: CWD, provider: 'claude' });
    const all = reg.skillRootsFor('all', [CWD]).roots;
    expect(new Set(all.map((r) => r.root)).size).toBe(all.length);
    // pi and mistral read the same folders: listed under the first
    expect(all.some((r) => r.provider === 'mistral')).toBe(false);
    expect(all.some((r) => r.provider === 'vibe')).toBe(true);
  });
});

describe('/api/mcp through the engine hook', () => {
  const get = (q) => route.GET({ url: new URL('http://x/api/mcp?cwd=' + encodeURIComponent(CWD) + q) }).then((r) => r.json());
  const post = (body) => route.POST({ request: new Request('http://x/api/mcp', { method: 'POST', body: JSON.stringify({ cwd: CWD, ...body }) }) });

  it('answers unsupported for an engine without the hook', async () => {
    expect(reg.mcpFor('vibe')).toBeNull();
    expect(await get('&provider=vibe')).toEqual({ servers: [], diagnostics: [], unsupported: true });
    const r = await post({ action: 'get', name: 'x', provider: 'vibe' });
    expect(r.status).toBe(400);
  });

  it('edits pi\'s config for `provider: "pi"` (desktop, Android) and lists it back', async () => {
    const r = await post({ action: 'save', provider: 'pi', scope: 'project', name: 'docs', config: { url: 'https://example.invalid/mcp' } });
    expect(r.status).toBe(200);
    expect(fs.existsSync(path.join(CWD, '.pi', 'mcp.json'))).toBe(true);
    const list = await get('&provider=pi&cached=1');
    expect(list.servers.map((s) => s.name)).toContain('docs');
    const d = await (await post({ action: 'get', provider: 'mistral', name: 'docs' })).json();
    expect(d).toMatchObject({ ok: true, url: 'https://example.invalid/mcp' });
    expect(d.rows).toContainEqual(['URL', 'https://example.invalid/mcp']);
    expect((await post({ action: 'remove', provider: 'pi', scope: 'project', name: 'docs' })).status).toBe(200);
  });

  it('refuses edits to an engine that does not allow them', async () => {
    const r = await post({ action: 'save', provider: 'claude', scope: 'project', name: 'x', config: {} });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toMatch(/not supported/);
  });
});
