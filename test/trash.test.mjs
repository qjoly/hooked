/*
 * Trash (server/trash.js) across engines: a Claude transcript moves to <project>/bin/, a pi session
 * file and a provider journal are renamed .trashed. Each comes back through restoreSession and is
 * listed by listTrashed meanwhile.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FX = path.join(import.meta.dirname, 'fixtures');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-trash-'));
process.env.HOOKED_DATA_DIR = path.join(TMP, 'data');
process.env.HOOKED_PROJECTS_DIR = path.join(TMP, 'projects');
process.env.HOOKED_PI_SESSIONS_DIR = path.join(TMP, 'pi-sessions');
process.env.HOOKED_AGENT_SESSIONS_DIR = path.join(TMP, 'journals');
fs.mkdirSync(process.env.HOOKED_DATA_DIR, { recursive: true });
fs.cpSync(path.join(FX, 'projects'), process.env.HOOKED_PROJECTS_DIR, { recursive: true });
fs.cpSync(path.join(FX, 'pi-sessions'), process.env.HOOKED_PI_SESSIONS_DIR, { recursive: true });
// A custom pi provider with its own profile: its sessions live in <agentDir>/sessions.
const WORK = path.join(TMP, 'work-agent');
const piFixture = path.join(FX, 'pi-sessions', '--tmp-projet-demo--', '2026-11-21T09-00-00-000Z_sess-pi-1.jsonl');
fs.mkdirSync(path.join(WORK, 'sessions', '--tmp-work--'), { recursive: true });
fs.writeFileSync(path.join(WORK, 'sessions', '--tmp-work--', '2026-11-22T09-00-00-000Z_sess-work-1.jsonl'),
  fs.readFileSync(piFixture, 'utf8').replace('"id":"sess-pi-1"', '"id":"sess-work-1"').replace('"cwd":"/tmp/projet-demo"', '"cwd":"/tmp/work"'));

let trash, sessions, settings, journal;
const call = (fn, id) => new Promise((resolve) => fn(id, (err, info) => resolve({ err, info })));

beforeAll(async () => {
  settings = await import('../server/settings.js');
  settings.writeSettings({ providers: {
    vibe: { engine: 'acp', label: 'Vibe', command: 'true' },
    work: { engine: 'pi', label: 'Work', agentDir: WORK },
  } });
  journal = await import('../server/engines/journal.js');
  const j = journal.openJournal('vibe', 'acp-1', { engine: 'acp', cwd: '/tmp/acp-proj' });
  j.user('hello journal');
  j.text('hi');
  j.turnEnd('end_turn');
  trash = await import('../server/trash.js');
  sessions = await import('../server/sessions.js');
});
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const listed = (id) => !!sessions.findSessionAny(id);
const inTrash = (id) => trash.listTrashed().find((t) => t.id === id);

describe('trash', () => {
  it('rejects an invalid id and an unknown session', async () => {
    expect((await call(trash.trashSession, '../x')).err.code).toBe(400);
    expect((await call(trash.trashSession, 'nope')).err.code).toBe(404);
    expect((await call(trash.restoreSession, 'nope')).err.code).toBe(404);
  });

  it('moves a Claude transcript to bin/ and back', async () => {
    const before = sessions.findSessionAny('sess-beta').file;
    const { err, info } = await call(trash.trashSession, 'sess-beta');
    expect(err).toBeFalsy();
    expect(info).toMatchObject({ id: 'sess-beta', from: before, to: path.join(path.dirname(before), 'bin', 'sess-beta.jsonl') });
    expect(fs.existsSync(info.to)).toBe(true);
    expect(listed('sess-beta')).toBe(false);
    expect(inTrash('sess-beta')).toMatchObject({ id: 'sess-beta', projectName: 'proj-beta', userPrompts: 1 });
    expect(inTrash('sess-beta').trashedAt).toBeTruthy();
    const back = await call(trash.restoreSession, 'sess-beta');
    expect(back.err).toBeFalsy();
    expect(back.info.to).toBe(before);
    expect(listed('sess-beta')).toBe(true);
    expect(inTrash('sess-beta')).toBeUndefined();
  });

  it('refuses to restore over an active transcript', async () => {
    const file = sessions.findSessionAny('sess-beta').file;
    await call(trash.trashSession, 'sess-beta');
    fs.copyFileSync(path.join(path.dirname(file), 'bin', 'sess-beta.jsonl'), file);
    expect((await call(trash.restoreSession, 'sess-beta')).err.code).toBe(409);
    fs.rmSync(path.join(path.dirname(file), 'bin'), { recursive: true });
  });

  it('renames a pi session .trashed and back', async () => {
    const file = sessions.findSessionAny('sess-pi-1').file;
    const { err, info } = await call(trash.trashSession, 'sess-pi-1');
    expect(err).toBeFalsy();
    expect(info).toMatchObject({ id: 'sess-pi-1', from: file, provider: 'pi' });
    expect(fs.existsSync(file + '.trashed')).toBe(true);
    expect(listed('sess-pi-1')).toBe(false);
    expect(inTrash('sess-pi-1')).toMatchObject({ provider: 'pi', project: '/tmp/projet-demo', projectName: 'projet-demo' });
    expect((await call(trash.restoreSession, 'sess-pi-1')).err).toBeFalsy();
    expect(fs.existsSync(file)).toBe(true);
    expect(listed('sess-pi-1')).toBe(true);
  });

  it('renames a provider journal .trashed and back', async () => {
    const file = sessions.findSessionAny('acp-1').file;
    const { err, info } = await call(trash.trashSession, 'acp-1');
    expect(err).toBeFalsy();
    expect(info).toMatchObject({ id: 'acp-1', provider: 'vibe' });
    expect(listed('acp-1')).toBe(false);
    expect(inTrash('acp-1')).toMatchObject({ provider: 'vibe', title: 'hello journal', projectName: 'acp-proj' });
    expect((await call(trash.restoreSession, 'acp-1')).err).toBeFalsy();
    expect(fs.existsSync(file)).toBe(true);
    expect(listed('acp-1')).toBe(true);
  });

  it("trashes, lists and restores a session of a custom pi provider's own agent dir", async () => {
    const s = sessions.findSessionAny('sess-work-1');
    expect(s.provider).toBe('work');
    const { err, info } = await call(trash.trashSession, 'sess-work-1');
    expect(err).toBeFalsy();
    expect(info.provider).toBe('work');
    expect(listed('sess-work-1')).toBe(false);
    expect(inTrash('sess-work-1')).toMatchObject({ provider: 'work', projectName: 'work' });
    expect(inTrash('sess-pi-1')).toBeUndefined();
    expect((await call(trash.restoreSession, 'sess-work-1')).err).toBeFalsy();
    expect(fs.existsSync(s.file)).toBe(true);
    expect(sessions.findSessionAny('sess-work-1').provider).toBe('work');
  });
});
