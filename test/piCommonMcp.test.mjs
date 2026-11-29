import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncCommonMcpToPi, toPiServer } from '../server/piCommonMcp.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-common-mcp-'));
const AGENT = path.join(TMP, 'agent');
const COMMON = path.join(TMP, 'mcp-common.json');
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const writeCommon = (servers) => fs.writeFileSync(COMMON, JSON.stringify({ mcpServers: servers }));
const piCfg = () => JSON.parse(fs.readFileSync(path.join(AGENT, 'mcp.json'), 'utf8')).mcpServers;
const sync = () => syncCommonMcpToPi(AGENT, { file: COMMON });

describe('common MCP servers for pi', () => {
  beforeEach(() => { fs.rmSync(AGENT, { recursive: true, force: true }); fs.rmSync(COMMON, { force: true }); });

  it('translates env references into pi interpolation', () => {
    expect(toPiServer({ type: 'http', url: 'https://x/mcp', headers: { Authorization: { fromEnv: 'TOK' } } }))
      .toEqual({ url: 'https://x/mcp', headers: { Authorization: '${TOK}' } });
    expect(toPiServer({ type: 'stdio', command: 'npx', args: ['-y', 'a'], env: { K: 'v' } }))
      .toEqual({ command: 'npx', args: ['-y', 'a'], env: { K: 'v' } });
    expect(toPiServer({ type: 'http', url: 'u', headers: { A: { file: '/s' } } })).toBeNull();
  });

  it('writes nothing when there is nothing to sync', () => {
    expect(sync().written).toEqual([]);
    expect(fs.existsSync(path.join(AGENT, 'mcp.json'))).toBe(false);
  });

  it('adds the common servers, keeps the user\'s own, and removes what left mcp-common.json', () => {
    fs.mkdirSync(AGENT, { recursive: true });
    fs.writeFileSync(path.join(AGENT, 'mcp.json'), JSON.stringify({ mcpServers: { mine: { url: 'https://mine' }, github: { url: 'https://user-gh' } } }));
    writeCommon({
      github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: { fromEnv: 'GH_AUTH' } } },
      ctx: { command: 'npx', args: ['-y', 'ctx'] },
      secretfile: { type: 'http', url: 'https://s', headers: { K: { file: '/etc/k' } } },
    });
    const r = sync();
    expect(r.written).toEqual(['ctx']);
    expect(r.warnings.join(' ')).toMatch(/own "github"/);
    expect(r.warnings.join(' ')).toMatch(/"secretfile".*no pi equivalent/);
    expect(piCfg()).toEqual({ mine: { url: 'https://mine' }, github: { url: 'https://user-gh' }, ctx: { command: 'npx', args: ['-y', 'ctx'] } });

    writeCommon({});
    expect(sync().removed).toEqual(['ctx']);
    expect(Object.keys(piCfg())).toEqual(['mine', 'github']);
  });

  it('updates its own entry when mcp-common.json changes', () => {
    writeCommon({ github: { type: 'http', url: 'https://a/mcp', headers: { Authorization: { fromEnv: 'T' } } } });
    sync();
    writeCommon({ github: { type: 'http', url: 'https://b/mcp' } });
    sync();
    expect(piCfg().github).toEqual({ url: 'https://b/mcp' });
    expect((fs.statSync(path.join(AGENT, 'mcp.json')).mode & 0o777).toString(8)).toBe('600');
  });
});
