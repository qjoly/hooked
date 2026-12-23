/*
 * The tools and instructions that left the core (get_stats, get_digest, show_image/video/audio,
 * show_query, show_panel, request_pr_approval and the PR approval gate's instructions) against the core source from before they moved
 * (fixtures/extension-tools/history: mcp/ of the last commit where they were core), with every
 * setting that offers them on, and with the sessionSchedules flag off and on:
 * same names, descriptions, schemas, order and instructions, byte for byte, for the MCP server and
 * for hooked's pi package. The fixtures of extensionTools.test.mjs cover the same lists with those
 * settings off; neither is ever recaptured.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const ROOT = path.join(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-tools-history-'));
process.env.HOOKED_DATA_DIR = path.join(TMP, 'data');
process.env.HOOKED_EXTENSIONS_DIR = path.join(TMP, 'installed');
delete process.env.HOOKED_BUNDLED_EXTENSIONS_DIR;

const require = createRequire(import.meta.url);
const ext = await import('../server/extensions.js');
const { readSettings } = await import('../server/settings.js');
const mcp = require('../mcp/server.cjs');

// The old mcp/, run with the env the old agent.js set.
const OLD = path.join(ROOT, 'test', 'fixtures', 'extension-tools', 'history');
function oldServer(files, schedules = false) {
  const script = `
    const m = require(${JSON.stringify(path.join(OLD, 'server.cjs'))});
    const pick = (t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema });
    process.stdout.write(JSON.stringify({ tools: [...m.TOOLS, ...m.extensionTools(process.env.HOOKED_EXTENSION_TOOLS)].map(pick), core: m.TOOLS.map(pick) }));`;
  const env = { ...process.env, HOOKED_SHOW_WORK: '1', HOOKED_SHOW_PANELS: '1', HOOKED_PR_GATE: '1', HOOKED_EXTENSION_TOOLS: files };
  if (schedules) env.HOOKED_SESSION_SCHEDULES = '1';
  else delete env.HOOKED_SESSION_SCHEDULES;
  const out = JSON.parse(execFileSync('node', ['-e', script], { env }));
  const init = execFileSync('node', [path.join(OLD, 'server.cjs')], { env, input: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n' }).toString();
  return { ...out, instructions: JSON.parse(init.split('\n')[0]).result.instructions };
}

const pick = (t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema });
// show_panel's description and example changed on purpose when panels moved from Luau (rune-luau)
// to JavaScript (rune-psychoscript): the history fixtures above are frozen, so its bytes are
// excluded here, but its name and its place in the list stay pinned, like every other tool's.
const PANELS_CHANGED = 'show_panel';
const withoutChangedPanel = (l) => l.filter((t) => t.name !== PANELS_CHANGED);
const expectSameTools = (now, before) => {
  expect(now.map((t) => t.name)).toEqual(before.tools.map((t) => t.name));
  expect(JSON.stringify(withoutChangedPanel(now))).toBe(JSON.stringify(withoutChangedPanel(before.tools)));
};
const ALL_ON = () => ({ ...readSettings(), showWork: true, prGate: true, featureFlags: { ...readSettings().featureFlags, showPanels: true } });
// The extension tools the old core did not have: those of the extensions that were already
// extensions then (cron, flows, github), in each engine's order.
const legacyFiles = (order) => ['cron', 'flows', 'github']
  .map((id) => ({ id, file: path.join(ROOT, 'extensions', id, 'tools.cjs') }))
  .sort((a, b) => (order === 'page' ? ({ github: 50, cron: 80, flows: 90 }[a.id] - { github: 50, cron: 80, flows: 90 }[b.id]) : a.id.localeCompare(b.id)))
  .map((x) => x.file).join(',');

beforeAll(async () => {
  // The fixtures were captured while these extensions were on by default.
  const { ON_AT_CAPTURE } = await import('./bundledSettings.mjs');
  (await import('../server/settings.js')).writeSettings({ extensions: ON_AT_CAPTURE });
  await ext.bootExtensions({ service: false });
}, 120000);

describe('tools that left the core keep their bytes and their place', () => {
  it('MCP, with Show your work, Panels and the PR gate on', () => {
    const before = oldServer(legacyFiles('id'));
    const now = mcp.servedToolList(ext.sessionToolFiles('id', ALL_ON()).join(',')).map(pick);
    expect(before.tools.map((t) => t.name)).toContain('show_panel');
    expect(before.tools.map((t) => t.name)).toContain('request_pr_approval');
    expectSameTools(now, before);
  });

  it('pi, with the same settings', () => {
    const before = oldServer(legacyFiles('page'));
    const now = mcp.servedToolList(ext.sessionToolFiles('page', ALL_ON()).join(',')).map(pick);
    // The old pi package registered the core list, then the extension tools in page order.
    expectSameTools(now, before);
  });

  // The MCP server builds its core list when it loads: a fresh copy with the flag in its env.
  const withSchedules = () => {
    const file = require.resolve('../mcp/server.cjs');
    const saved = require.cache[file];
    delete require.cache[file];
    process.env.HOOKED_SESSION_SCHEDULES = '1';
    try { return require(file); } finally {
      delete process.env.HOOKED_SESSION_SCHEDULES;
      require.cache[file] = saved;
    }
  };

  it('MCP and pi with the sessionSchedules flag on: schedule_* still close the core list', () => {
    const m = withSchedules();
    for (const order of ['id', 'page']) {
      const before = oldServer(legacyFiles(order), true);
      const now = m.servedToolList(ext.sessionToolFiles(order, ALL_ON()).join(',')).map(pick);
      expect(before.tools.map((t) => t.name)).toContain('schedule_in_session');
      expectSameTools(now, before);
    }
  });

  it('the MCP instructions, with the PR gate on and off', () => {
    const before = oldServer('');
    const extra = ext.sessionInstructions(ALL_ON());
    const init = (env) => JSON.parse(execFileSync('node', [path.join(ROOT, 'mcp', 'server.cjs')], {
      env: { ...process.env, ...env }, input: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n',
    }).toString().split('\n')[0]).result.instructions;
    expect(init({ HOOKED_EXTENSION_INSTRUCTIONS: extra })).toBe(before.instructions);
    expect(ext.sessionInstructions({ ...ALL_ON(), prGate: false })).toBe('');
    expect(ext.sessionInstructions({ ...ALL_ON(), extensions: { 'pr-gate': false } })).toBe('');
  });

  it('a switched-off extension takes its tools out, the rest stays in place', () => {
    const names = (patch) => mcp.servedToolList(ext.sessionToolFiles('id', { ...ALL_ON(), ...patch }).join(',')).map((t) => t.name);
    const all = names({});
    expect(names({ extensions: { grafana: false } })).toEqual(all.filter((n) => n !== 'show_query'));
    expect(names({ showWork: false })).toEqual(all.filter((n) => !/^show_(image|video|audio)$/.test(n)));
    expect(names({ extensions: { panels: false } })).toEqual(all.filter((n) => n !== 'show_panel'));
    expect(names({ extensions: { 'pr-gate': false } })).toEqual(all.filter((n) => n !== 'request_pr_approval'));
    expect(names({ prGate: false })).toEqual(all.filter((n) => n !== 'request_pr_approval'));
  });
});
