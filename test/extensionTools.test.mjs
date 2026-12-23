/*
 * The prompt cache across the move to extensions: with every module and extension on, the tools a
 * new session gets (names, descriptions, schemas, order) are byte-identical to those captured on
 * origin/main before Cron became an extension (test/fixtures/extension-tools/), for the MCP server
 * (Claude, ACP) and for hooked's pi package. A tool that moved out of the core keeps its place
 * (`after`, mcp/extensionTools.cjs mergeTools). Same with the sessionSchedules flag on
 * (HOOKED_SESSION_SCHEDULES=1), whose schedule_* tools close the core list
 * (fixtures *-schedules.json, captured on origin/main after #211). And with main's defaults since
 * #243 and #248, sessionSchedules and prGate on, where request_pr_approval comes just before the
 * schedule tools (fixtures *-defaults.json, captured on origin/main after #248).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-ext-tools-'));
process.env.HOOKED_DATA_DIR = TMP;
process.env.HOOKED_EXTENSIONS_DIR = path.join(TMP, 'installed');
delete process.env.HOOKED_BUNDLED_EXTENSIONS_DIR;

const require = createRequire(import.meta.url);
const FX = path.join(import.meta.dirname, 'fixtures', 'extension-tools');
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(FX, name), 'utf8'));
const ext = await import('../server/extensions.js');
const { registerHookedTools } = await import('../pi-package/extensions/tools.js');
const mcp = require('../mcp/server.cjs');
const { readSettings } = await import('../server/settings.js');
// The fixtures were captured from a server started with no HOOKED_SHOW_WORK, no HOOKED_SHOW_PANELS
// and (but *-defaults.json) no HOOKED_PR_GATE: the settings that offer those tools are off here
// (toolsWhen). extensionToolsHistory.test.mjs compares the list with them on against the source of
// the core before they moved.
const AS_CAPTURED = () => ({ ...readSettings(), showWork: false, prGate: false, featureFlags: { ...readSettings().featureFlags, showPanels: false } });

beforeAll(async () => {
  // The fixtures were captured while these extensions were on by default.
  const { ON_AT_CAPTURE } = await import('./bundledSettings.mjs');
  (await import('../server/settings.js')).writeSettings({ extensions: ON_AT_CAPTURE });
  await ext.bootExtensions({ service: false });
}, 120000);

describe('tool invariance', () => {
  it('the bundled extensions loaded with no error', () => {
    const { extensions, rejected } = ext.listExtensions();
    expect(rejected).toEqual([]);
    expect(extensions.find((e) => e.id === 'cron')).toMatchObject({ active: true, errors: [] });
  });

  it('MCP: same tools, same order, same bytes', () => {
    const served = mcp.servedToolList(ext.sessionToolFiles('id', AS_CAPTURED()).join(','))
      .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
    expect(JSON.stringify(served, null, 1) + '\n').toBe(fs.readFileSync(path.join(FX, 'mcp.json'), 'utf8'));
  });

  it('pi: same tools, same order, same bytes', () => {
    const registered = [];
    const pi = { registerTool: (t) => registered.push({ name: t.name, label: t.label, description: t.description, parameters: t.parameters }) };
    registerHookedTools(pi, mcp.servedToolList(ext.sessionToolFiles('page', AS_CAPTURED()).join(',')), mcp.resultFrom);
    expect(registered).toEqual(fixture('pi.json'));
  });

  // The MCP server builds TOOLS when it loads: load a fresh copy with the flags in its env.
  const withEnv = (env) => {
    const file = require.resolve('../mcp/server.cjs');
    const saved = require.cache[file];
    delete require.cache[file];
    Object.assign(process.env, env);
    try { return require(file); } finally {
      for (const k of Object.keys(env)) delete process.env[k];
      require.cache[file] = saved;
    }
  };
  const withSchedules = () => withEnv({ HOOKED_SESSION_SCHEDULES: '1' });

  it('MCP with sessionSchedules on: schedule tools close the core list, same bytes', () => {
    const m = withSchedules();
    const served = m.servedToolList(ext.sessionToolFiles('id', AS_CAPTURED()).join(','))
      .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
    expect(JSON.stringify(served, null, 1) + '\n').toBe(fs.readFileSync(path.join(FX, 'mcp-schedules.json'), 'utf8'));
  });

  it('pi with sessionSchedules on: same tools, same order, same bytes', () => {
    const m = withSchedules();
    const registered = [];
    const pi = { registerTool: (t) => registered.push({ name: t.name, label: t.label, description: t.description, parameters: t.parameters }) };
    registerHookedTools(pi, m.servedToolList(ext.sessionToolFiles('page', AS_CAPTURED()).join(',')), m.resultFrom);
    expect(registered).toEqual(fixture('pi-schedules.json'));
  });

  // The PR gate is an extension here (pr-gate, toolsWhen `prGate`), not HOOKED_PR_GATE.
  const DEFAULTS = () => ({ ...AS_CAPTURED(), prGate: true });

  it('MCP with the default settings (schedules and PR gate on): same tools, same order, same bytes', () => {
    const m = withSchedules();
    const served = m.servedToolList(ext.sessionToolFiles('id', DEFAULTS()).join(','))
      .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
    expect(JSON.stringify(served, null, 1) + '\n').toBe(fs.readFileSync(path.join(FX, 'mcp-defaults.json'), 'utf8'));
  });

  it('pi with the default settings (schedules and PR gate on): same tools, same order, same bytes', () => {
    const m = withSchedules();
    const registered = [];
    const pi = { registerTool: (t) => registered.push({ name: t.name, label: t.label, description: t.description, parameters: t.parameters }) };
    registerHookedTools(pi, m.servedToolList(ext.sessionToolFiles('page', DEFAULTS()).join(',')), m.resultFrom);
    expect(registered).toEqual(fixture('pi-defaults.json'));
  });

  it('an extension tool never shadows a core tool', () => {
    const file = path.join(TMP, 'clash-tools.cjs');
    fs.writeFileSync(file, "module.exports = () => ({ tools: [{ name: 'list_sessions', description: 'x', inputSchema: { type: 'object' } }, { name: 'own_tool', description: 'y', inputSchema: { type: 'object' } }] });");
    expect(mcp.extensionTools(file).map((t) => t.name)).toEqual(['own_tool']);
    expect(mcp.extensionTools(`${file},${file}`).map((t) => t.name)).toEqual(['own_tool']);
  });

  it('an extension switched off drops its tools from new sessions only', async () => {
    const { ON_AT_CAPTURE } = await import('./bundledSettings.mjs');
    const off = { extensions: { ...ON_AT_CAPTURE, cron: false } };
    const names = mcp.extensionTools(ext.sessionToolFiles('id', off).join(',')).map((t) => t.name);
    expect(names).not.toContain('list_cron_tasks');
    expect(names).toContain('flow_report');
  });

  it('an extension tool anchored in the core list leaves it when the extension is off, the rest unmoved', () => {
    const names = (patch = {}) => mcp.servedToolList(ext.sessionToolFiles('id', { ...AS_CAPTURED(), ...patch }).join(',')).map((t) => t.name);
    const all = names();
    expect(all.slice(all.indexOf('search_sessions'), all.indexOf('search_sessions') + 3)).toEqual(['search_sessions', 'get_stats', 'get_digest']);
    expect(names({ extensions: { stats: false } })).toEqual(all.filter((n) => n !== 'get_stats'));
    expect(names({ extensions: { digest: false, stats: false } })).toEqual(all.filter((n) => n !== 'get_stats' && n !== 'get_digest'));
  });
});
