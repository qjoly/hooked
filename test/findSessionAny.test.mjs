/*
 * findSessionAny (server/sessions.js) without the full scan: the Claude engine's `find` hook stats
 * `<project>/<id>.jsonl` across a cached list of project folders, and engines without the hook
 * (pi, ACP journals) are scanned. Every case checks the answer against the full scan, the
 * reference, right after the store changed: nothing may come back stale or missing.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FX = path.join(import.meta.dirname, 'fixtures');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-find-'));
const PROJECTS = path.join(TMP, 'projects');
process.env.HOOKED_DATA_DIR = path.join(TMP, 'data');
process.env.HOOKED_PROJECTS_DIR = PROJECTS;
process.env.HOOKED_PI_SESSIONS_DIR = path.join(TMP, 'pi-sessions');
process.env.HOOKED_AGENT_SESSIONS_DIR = path.join(TMP, 'journals');
fs.mkdirSync(process.env.HOOKED_DATA_DIR, { recursive: true });
fs.cpSync(path.join(FX, 'projects'), PROJECTS, { recursive: true });
fs.cpSync(path.join(FX, 'pi-sessions'), process.env.HOOKED_PI_SESSIONS_DIR, { recursive: true });

const BETA = path.join(PROJECTS, '-Users-test-proj-beta');
const ALPHA = path.join(PROJECTS, '-Users-test-proj-alpha');
const BETA_LINES = fs.readFileSync(path.join(BETA, 'sess-beta.jsonl'), 'utf8');

let sessions, providers, trash, journal;
beforeAll(async () => {
  const settings = await import('../server/settings.js');
  settings.writeSettings({ providers: { vibe: { engine: 'acp', label: 'Vibe', command: 'true' } } });
  journal = await import('../server/engines/journal.js');
  const j = journal.openJournal('vibe', 'acp-1', { engine: 'acp', cwd: '/tmp/acp-proj' });
  j.user('hello journal');
  j.turnEnd('end_turn');
  providers = await import('../server/providers.js');
  sessions = await import('../server/sessions.js');
  trash = await import('../server/trash.js');
});
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const find = (id) => sessions.findSessionAny(id);
const scanned = (id) => providers.scanProviderSessions().find((s) => s.id === id) || null;
// Same answer as the scan, field for field.
const same = (id) => {
  const got = find(id);
  expect(JSON.parse(JSON.stringify(got))).toEqual(JSON.parse(JSON.stringify(scanned(id))));
  return got;
};
const transcript = (id, cwd, extra = '') =>
  BETA_LINES.replaceAll('"sessionId":"sess-beta"', `"sessionId":"${id}"`).replaceAll('/Users/test/proj-beta', cwd) + extra;
const userLine = (text, ts) =>
  JSON.stringify({ type: 'user', isSidechain: false, timestamp: ts, message: { role: 'user', content: text } }) + '\n';
const call = (fn, id) => new Promise((resolve) => fn(id, (err, info) => resolve({ err, info })));

describe('findSessionAny', () => {
  it('answers like the full scan for every session of every engine', () => {
    const all = providers.scanProviderSessions();
    expect(all.map((s) => s.engine).sort()).toEqual(expect.arrayContaining(['acp', 'claude', 'pi']));
    for (const s of all) {
      const got = find(s.id);
      expect(got && got.id).toBe(s.id);
      expect(got.engine).toBe(s.engine);
      expect(got.provider).toBe(s.provider);
      expect(JSON.parse(JSON.stringify(got))).toEqual(JSON.parse(JSON.stringify(s)));
    }
  });

  it('returns null for an unknown id, a flat sub-agent transcript and path-like ids', () => {
    for (const id of ['nope', 'agent-orphan', '../projects', 'a/b', '.', '..', '']) {
      expect(find(id)).toBeNull();
      expect(scanned(id)).toBeNull();
    }
  });

  it('sees a transcript created in an existing project folder at once', () => {
    expect(find('fresh-1')).toBeNull(); // the project-folder list is cached now
    fs.writeFileSync(path.join(BETA, 'fresh-1.jsonl'), transcript('fresh-1', '/Users/test/proj-beta'));
    expect(same('fresh-1').file).toBe(path.join(BETA, 'fresh-1.jsonl'));
  });

  it('sees a transcript in a project folder created after the last lookup', () => {
    expect(find('fresh-2')).toBeNull();
    const dir = path.join(PROJECTS, '-Users-test-proj-gamma');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'fresh-2.jsonl'), transcript('fresh-2', '/Users/test/proj-gamma'));
    expect(same('fresh-2')).toMatchObject({ project: '/Users/test/proj-gamma', file: path.join(dir, 'fresh-2.jsonl') });
  });

  it('never freezes what is read from a growing transcript', () => {
    const file = path.join(BETA, 'grow-1.jsonl');
    fs.writeFileSync(file, transcript('grow-1', '/Users/test/proj-beta'));
    // A copy: the incremental reader may update the summary object in place.
    const before = { ...same('grow-1') };
    fs.appendFileSync(file, userLine('one more thing', '2026-06-10T08:00:00.000Z'));
    const after = same('grow-1');
    expect(after.userPrompts).toBe(before.userPrompts + 1);
    expect(after.lastPrompt).toBe('one more thing');
    expect(after.lastTs).toBe('2026-06-10T08:00:00.000Z');
  });

  it('follows a transcript deleted, then moved to another project folder', () => {
    const file = path.join(BETA, 'move-1.jsonl');
    fs.writeFileSync(file, transcript('move-1', '/Users/test/proj-beta'));
    expect(same('move-1').file).toBe(file);
    const moved = path.join(ALPHA, 'move-1.jsonl');
    fs.renameSync(file, moved);
    expect(same('move-1').file).toBe(moved);
    fs.rmSync(moved);
    expect(find('move-1')).toBeNull();
  });

  it('drops a session at once when it goes to the trash, and brings it back on restore', async () => {
    const before = same('sess-beta');
    expect((await call(trash.trashSession, 'sess-beta')).err).toBeFalsy();
    expect(find('sess-beta')).toBeNull();
    expect(scanned('sess-beta')).toBeNull();
    expect((await call(trash.restoreSession, 'sess-beta')).err).toBeFalsy();
    expect(same('sess-beta').file).toBe(before.file);

    expect((await call(trash.trashSession, 'sess-pi-1')).err).toBeFalsy();
    expect(find('sess-pi-1')).toBeNull();
    expect((await call(trash.restoreSession, 'sess-pi-1')).err).toBeFalsy();
    expect(same('sess-pi-1').engine).toBe('pi');

    expect((await call(trash.trashSession, 'acp-1')).err).toBeFalsy();
    expect(find('acp-1')).toBeNull();
    expect((await call(trash.restoreSession, 'acp-1')).err).toBeFalsy();
    expect(same('acp-1').provider).toBe('vibe');
  });

  it('hides a pi-claude-bridge shadow transcript, as the scan does', () => {
    const shadow = JSON.stringify({
      type: 'assistant', timestamp: '2026-06-09T14:00:06.000Z',
      message: { id: 'sh-1', model: 'claude-sonnet-4-6', content: [{ type: 'tool_use', id: 'sh-tu', name: 'mcp__custom-tools__read', input: {} }] },
    }) + '\n';
    const userOnly = BETA_LINES.split('\n')[0].replace('"sessionId":"sess-beta"', '"sessionId":"shadow-1"') + '\n';
    fs.writeFileSync(path.join(BETA, 'shadow-1.jsonl'), userOnly);
    expect(same('shadow-1')).toBeTruthy(); // no tool call yet: not decided, listed
    fs.appendFileSync(path.join(BETA, 'shadow-1.jsonl'), shadow);
    expect(find('shadow-1')).toBeNull(); // every tool call goes to the bridge now
    expect(scanned('shadow-1')).toBeNull();
  });

  it('resolves an id present in two project folders to the transcript the scan picks', () => {
    fs.writeFileSync(path.join(ALPHA, 'dup-1.jsonl'), transcript('dup-1', '/Users/test/proj-alpha'));
    fs.writeFileSync(path.join(BETA, 'dup-1.jsonl'), transcript('dup-1', '/Users/test/proj-beta'));
    same('dup-1');
    fs.rmSync(path.join(scanned('dup-1').file));
    same('dup-1');
  });
});
