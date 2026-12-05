/*
 * show_image / show_video / show_audio (hooked MCP tools): parsing into a `show` part, the /api/user-file
 * allowlist for their files, and the HOOKED_SHOW_WORK gate on the MCP tool list.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as lib from '../server/index.js';

describe('toolShowWork', () => {
  it('ignores other tools and calls without a path', () => {
    expect(lib.toolShowWork('Read', { path: '/a.png' }, '/w')).toBeNull();
    expect(lib.toolShowWork('mcp__hooked__show_image', {}, '/w')).toBeNull();
  });
  it('resolves paths, keeps only http(s) urls and sanitizes the lists', () => {
    const r = lib.toolShowWork('mcp__hooked__show_video', {
      path: 'after.webm', compare: '/abs/before.webm', title: 'Pricing', url: 'javascript:alert(1)',
      changes: [{ title: 'Toggle', at: 3.2 }, { at: 1 }, 'junk'],
      checks: [{ name: 'billing', ok: true, at: -1 }],
      summary: [1, 2, 3, 4].map((i) => ({ label: 's' + i, ok: true })),
    }, '/work');
    expect(r).toMatchObject({ kind: 'video', path: '/work/after.webm', compare: '/abs/before.webm', title: 'Pricing', url: '' });
    expect(r.changes).toEqual([{ title: 'Toggle', detail: '', at: 3.2 }]);
    expect(r.checks).toEqual([{ name: 'billing', ok: true, at: null }]);
    expect(r.summary).toHaveLength(3);
  });
  it('knows the tool under the pi and ACP names', () => {
    expect(lib.toolShowWork('hooked_show_image', { path: '/a.png' }, '/w')).toMatchObject({ kind: 'image', path: '/a.png' });
    expect(lib.toolShowWork('mcp_hooked.show_image', { path: 'a.png' }, '/w')).toMatchObject({ kind: 'image', path: '/w/a.png' });
    expect(lib.toolShowWork('other', { path: '/a.png' }, '/w')).toBeNull();
    expect(lib.toolShowWork('show_image', { path: '/a.png' }, '/w')).toBeNull(); // another server's tool
    expect(lib.showToolPaths('hooked_show_video', { path: 'a.mp4', compare: '/b.mp4' }, '/w')).toEqual(['/w/a.mp4', '/b.mp4']);
  });
  it('maps show_audio to the audio kind', () => {
    expect(lib.toolShowWork('mcp__hooked__show_audio', { path: 'take2.mp3' }, '/work'))
      .toMatchObject({ kind: 'audio', path: '/work/take2.mp3', name: 'take2.mp3' });
  });
});

describe('readUserFile — show_* allowlist', () => {
  let root;
  const pdir = () => path.join(root, 'projects');
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'hsw-'));
    for (const f of ['after.mp4', 'before.mp4', 'other.mp4', 'take.mp3']) fs.writeFileSync(path.join(root, f), 'x');
    fs.mkdirSync(path.join(pdir(), '-p'), { recursive: true });
    const line = { type: 'assistant', cwd: root, message: { content: [
      { type: 'tool_use', id: 't1', name: 'mcp__hooked__show_video', input: { path: 'after.mp4', compare: path.join(root, 'before.mp4') } },
      { type: 'tool_use', id: 't2', name: 'mcp__hooked__show_audio', input: { path: 'take.mp3' } },
    ] } };
    fs.writeFileSync(path.join(pdir(), '-p', 's1.jsonl'), JSON.stringify(line) + '\n');
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('serves the shown file and its before side, as inline video', () => {
    const r = lib.readUserFile('s1', '', path.join(root, 'after.mp4'), pdir());
    expect(r).toMatchObject({ contentType: 'video/mp4', attachment: false });
    expect(lib.readUserFile('s1', '', path.join(root, 'before.mp4'), pdir())).not.toBeNull();
  });
  it('serves a shown audio file inline', () => {
    expect(lib.readUserFile('s1', '', path.join(root, 'take.mp3'), pdir()))
      .toMatchObject({ contentType: 'audio/mpeg', attachment: false });
  });
  it('refuses a neighbour that was never shown', () => {
    expect(lib.readUserFile('s1', '', path.join(root, 'other.mp4'), pdir())).toBeNull();
  });
});

describe('MCP show tools and instructions (extensions show-work, pr-gate)', () => {
  const rpc = (method, env) => {
    const out = execFileSync('node', ['mcp/server.cjs'], {
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} }) + '\n',
      env: { ...process.env, HOOKED_EXTENSION_TOOLS: '', HOOKED_EXTENSION_INSTRUCTIONS: '', ...env },
    }).toString();
    return JSON.parse(out.split('\n')[0]).result;
  };
  const SHOW = path.resolve('extensions/show-work/tools.cjs');
  it('lists show_image / show_video / show_audio only when hooked passes the extension, after get_digest', () => {
    const names = rpc('tools/list', { HOOKED_EXTENSION_TOOLS: [path.resolve('extensions/digest/tools.cjs'), SHOW].join(',') }).tools.map((t) => t.name);
    expect(names.slice(names.indexOf('get_digest'), names.indexOf('get_digest') + 4)).toEqual(['get_digest', 'show_image', 'show_video', 'show_audio']);
    expect(rpc('tools/list', {}).tools.map((t) => t.name)).not.toContain('show_image');
  });
  it('appends the instructions hooked passes (the PR approval gate), and nothing else', async () => {
    const { PR_GATE_INSTRUCTIONS } = await import('../extensions/pr-gate/server/index.js');
    expect(rpc('initialize', { HOOKED_EXTENSION_INSTRUCTIONS: PR_GATE_INSTRUCTIONS }).instructions).toContain('request_pr_approval');
    expect(rpc('initialize', {}).instructions).not.toContain('request_pr_approval');
  });
  it('lists request_pr_approval only when hooked passes the extension, after show_query', () => {
    const files = [path.resolve('extensions/grafana/tools.cjs'), path.resolve('extensions/pr-gate/tools.cjs')].join(',');
    const names = rpc('tools/list', { HOOKED_EXTENSION_TOOLS: files }).tools.map((t) => t.name);
    expect(names[names.indexOf('show_query') + 1]).toBe('request_pr_approval');
    expect(rpc('tools/list', {}).tools.map((t) => t.name)).not.toContain('request_pr_approval');
  });
  // The pi package reads the instructions through require(), not the MCP handshake.
  it('exports the extensions\' instructions for the pi package', () => {
    const read = (text) => execFileSync('node', ['-e', "process.stdout.write(require('./mcp/server.cjs').SERVER_INSTRUCTIONS)"], {
      input: '',
      env: { ...process.env, HOOKED_EXTENSION_INSTRUCTIONS: text },
    }).toString();
    expect(read('Use request_pr_approval.')).toContain('Use request_pr_approval.');
    expect(read('')).not.toContain('request_pr_approval');
  });
});

describe('MCP server started by hand (no HOOKED_EXTENSION_TOOLS)', () => {
  const list = (settings) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hsw-mcp-'));
    fs.mkdirSync(path.join(dir, 'extensions'));
    if (settings) fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings));
    const env = { ...process.env, HOOKED_DATA_DIR: dir, HOOKED_EXTENSIONS_DIR: path.join(dir, 'extensions') };
    delete env.HOOKED_EXTENSION_TOOLS;
    const out = execFileSync('node', ['mcp/server.cjs'], { input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) + '\n', env }).toString();
    return JSON.parse(out.split('\n')[0]).result.tools.map((t) => t.name);
  };
  it('applies the switches and toolsWhen of settings.json', () => {
    expect(list({ showWork: false })).not.toContain('show_image');
    expect(list({ showWork: true })).toContain('show_image');
    expect(list({ extensions: { stats: false } })).not.toContain('get_stats');
    expect(list({})).toContain('get_stats');
  });
  it('filters nothing without a readable settings.json', () => {
    expect(list(null)).toContain('show_image');
  });
});
