/*
 * Shared features read through engine hooks, on a journaled (ACP) session: the Review lens's
 * changes from the diffs the agent reported, screenshots and served files from its tool paths, a
 * tool call read back in full (Grafana's result view), and the per-provider usage of the top bar.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-jhooks-'));
process.env.HOOKED_DATA_DIR = path.join(TMP, 'data');
process.env.HOOKED_AGENT_SESSIONS_DIR = path.join(TMP, 'journals');
fs.mkdirSync(process.env.HOOKED_DATA_DIR, { recursive: true });
const PROJ = path.join(TMP, 'proj');
fs.mkdirSync(PROJ, { recursive: true });
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const matrix = { data: { resultType: 'matrix', result: [{ metric: { a: '1' }, values: [[1, '2']] }] } };

let lib, journal, s;
beforeAll(async () => {
  (await import('../server/settings.js')).writeSettings({ providers: { vibe: { engine: 'acp', label: 'Vibe', command: 'true' } } });
  journal = await import('../server/engines/journal.js');
  lib = await import('../server/index.js');
  fs.writeFileSync(path.join(PROJ, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(PROJ, 'b.txt'), 'new\n');
  fs.writeFileSync(path.join(PROJ, 'shot.png'), PNG);
  fs.writeFileSync(path.join(PROJ, 'other.png'), PNG);
  const j = journal.openJournal('vibe', 'acp-r', { engine: 'acp', cwd: PROJ });
  j.user('edit things');
  j.tool({ id: 't1', name: 'edit', input: { path: 'a.txt' } });
  j.toolUpdate({ id: 't1', status: 'completed', diffs: [{ path: path.join(PROJ, 'a.txt'), oldText: 'one\n', newText: 'two\n' }] });
  j.tool({ id: 't2', name: 'write', input: { path: 'b.txt' } });
  j.toolUpdate({ id: 't2', status: 'completed', diffs: [{ path: 'b.txt', oldText: null, newText: 'new\n' }] });
  j.tool({ id: 't3', name: 'read', input: { path: 'shot.png' } });
  j.tool({ id: 't4', name: 'mcp__gw__grafana_query_prometheus', input: { query: 'up' } });
  j.toolUpdate({ id: 't4', status: 'completed', output: JSON.stringify(matrix) });
  j.turnEnd('end_turn');
  s = lib.findSessionAny('acp-r');
});
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

describe('journaled session through engine hooks', () => {
  it('feeds the Review lens from the reported diffs', () => {
    const ch = lib.buildFileChanges(s);
    const a = ch.find((c) => c.name === 'a.txt');
    expect(a.original).toBe('one\n');
    expect(a.ops[0]).toMatchObject({ kind: 'edit', old: 'one\n', new: 'two\n' });
    expect(ch.find((c) => c.name === 'b.txt').file).toBe(path.join(PROJ, 'b.txt'));
    expect(lib.buildFileChangeFull(s, path.join(PROJ, 'a.txt')).original).toBe('one\n');
    expect(lib.buildFileChangeFull(s, path.join(PROJ, 'nope.txt'))).toBeNull();
  });

  it('lists and serves the images its tools read, nothing else', () => {
    expect(lib.engineForSession(s).screenshots(s).map((x) => x.name)).toEqual(['shot.png']);
    expect(lib.readScreenshot('acp-r', path.join(PROJ, 'shot.png')).buffer.equals(PNG)).toBe(true);
    expect(lib.readScreenshot('acp-r', path.join(PROJ, 'other.png'))).toBeNull();
  });

  it('serves the files its tools touched, and none for a sub-agent', () => {
    expect(lib.readUserFile('acp-r', '', path.join(PROJ, 'b.txt')).buffer.toString()).toBe('new\n');
    expect(lib.readUserFile('acp-r', 'x', path.join(PROJ, 'b.txt'))).toBeNull();
  });

  it("reads a Grafana query's result back through toolCall", async () => {
    const { readQueryResult, useQueryContext } = await import('../extensions/grafana/server/queryResult.js');
    useQueryContext({ findSessionAny: lib.findSessionAny, engineForSession: lib.engineForSession });
    const r = readQueryResult('acp-r', '', 't4');
    expect(r).toMatchObject({ tool: 'prometheus', input: { query: 'up' } });
    expect(r.data.series).toHaveLength(1);
    expect(readQueryResult('acp-r', '', 't1')).toBeNull();
  });

  it('shows usage for providers without rate limits only', () => {
    const u = lib.buildProviderUsage([s, { id: 'c1', provider: 'claude', engine: 'claude', lastTs: s.lastTs }], {});
    expect(Object.keys(u)).toEqual(['vibe']);
    expect(u.vibe.sessionId).toBe('acp-r');
  });
});
