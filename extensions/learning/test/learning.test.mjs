import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reviewDue, parseReviewAnswer, renderSkillMd, reviewPrompt, skillsForPrompt, TURN_INTERVAL, TOOL_INTERVAL, MAX_INLINE_SKILLS } from '../lib/learning.js';
import { extensionOn } from '../../../src/lib/extensions.js';

const MANIFEST = JSON.parse(fs.readFileSync(new URL('../extension.json', import.meta.url), 'utf8'));
const on = (settings) => extensionOn(settings, MANIFEST.id, MANIFEST.default);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-learned-'));
process.env.HOOKED_LEARNED_DIR = TMP;
const lib = await import('../server/library.js');
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const action = (over = {}) => ({ op: 'create', name: 'git-commits', description: 'How this user wants commits.', body: '- Sign every commit.', ...over });

describe('learning rules', () => {
  it('is off until switched on', () => {
    expect(on({})).toBe(false);
    expect(on({ extensions: { learning: true } })).toBe(true);
    expect(on({ extensions: { learning: false } })).toBe(false);
  });

  it('a review is due on either counter', () => {
    expect(reviewDue({ turns: TURN_INTERVAL - 1, toolIters: TOOL_INTERVAL - 1 })).toBe(false);
    expect(reviewDue({ turns: TURN_INTERVAL, toolIters: 0 })).toBe(true);
    expect(reviewDue({ turns: 0, toolIters: TOOL_INTERVAL })).toBe(true);
  });

  it('keeps the valid actions of the last json block', () => {
    const text = 'Thinking…\n```json\n{"actions":[]}\n```\nFinal:\n```json\n' + JSON.stringify({ actions: [
      action(),
      action({ name: 'Bad Name' }),
      action({ name: 'locked-one' }),
      action({ name: 'over-the-limit' }),
    ] }) + '\n```';
    const r = parseReviewAnswer(text, { existing: [], locked: ['locked-one'] });
    expect(r.actions.map((a) => a.name)).toEqual(['git-commits']);
    expect(r.rejected.map((x) => x.reason)).toEqual(['invalid name', 'locked']);
    const upd = '```json\n' + JSON.stringify({ actions: [action({ op: 'update' })] }) + '\n```';
    expect(parseReviewAnswer(upd).rejected[0].reason).toBe('no such skill');
  });

  it('puts the existing skills in the prompt while they fit, then only their index', () => {
    const small = { name: 'a-skill', description: 'A.', raw: '---\nname: a-skill\n---\n\nRule A.' };
    const big = { name: 'big-skill', description: 'Big.', raw: 'x'.repeat(MAX_INLINE_SKILLS) };
    const p = reviewPrompt({ skills: [small, big], locked: ['a-skill'], dir: '/lib' });
    expect(p).toContain('### a-skill (locked, do not update)\n---\nname: a-skill');
    expect(p).toContain('### big-skill\n(Big.; full text not included)');
    expect(p).toMatch(/Do not call any tool/);
    expect(skillsForPrompt([])).toBe('(none yet)');
  });

  it('reports an answer that is not JSON', () => {
    expect(parseReviewAnswer('Nothing to save.').error).toBe('no JSON answer');
    expect(parseReviewAnswer('```json\n{"actions":[]}\n```')).toEqual({ actions: [], rejected: [], error: null });
  });
});

describe('learned library', () => {
  beforeEach(() => { fs.rmSync(TMP, { recursive: true, force: true }); fs.mkdirSync(TMP); });

  it('is a plugin whose skills can be written, archived and restored', () => {
    lib.ensureLibrary();
    expect(JSON.parse(fs.readFileSync(path.join(TMP, '.claude-plugin', 'plugin.json'), 'utf8')).name).toBe('hooked-learned');
    expect(lib.applyActions([action()], { session: 's1' })).toHaveLength(1);
    expect(fs.readFileSync(path.join(TMP, 'skills', 'git-commits', 'SKILL.md'), 'utf8')).toBe(renderSkillMd(action()));
    expect(lib.listLearned().skills[0]).toMatchObject({ name: 'git-commits', description: 'How this user wants commits.' });
    lib.archiveSkill('git-commits');
    expect(lib.listLearned()).toMatchObject({ skills: [], archived: [{ name: 'git-commits' }] });
    lib.restoreSkill('git-commits');
    expect(lib.listLearned().skills).toHaveLength(1);
  });

  it('never writes a locked skill, and reverts an update', () => {
    lib.applyActions([action()]);
    const [upd] = lib.applyActions([action({ op: 'update', body: '- Never sign.' })]);
    lib.revertEntry(upd.id);
    expect(fs.readFileSync(path.join(TMP, 'skills', 'git-commits', 'SKILL.md'), 'utf8')).toContain('Sign every commit');
    lib.setLocked('git-commits', true);
    expect(lib.applyActions([action({ op: 'update', body: 'x' })])).toEqual([]);
    expect(lib.readLearned('git-commits').history.map((e) => e.op)).toEqual(['revert', 'update', 'create']);
  });

  it('refuses names that could leave the library', () => {
    expect(() => lib.archiveSkill('../x')).toThrow('invalid skill name');
    expect(() => lib.deleteArchived('git-commits')).toThrow('only an archived skill');
  });
});

describe('review trigger', async () => {
  const review = await import('../server/review.js');
  const sessions = {
    claude: { engine: 'claude', cwd: '/p', sideFork: true },
    pi: { engine: 'pi', cwd: '/p', sideFork: true },
    acp: { engine: 'acp', cwd: '/p', sideFork: false },
  };
  review.useReviewContext({ agentSession: (id) => sessions[id] || null, liveSessionIds: () => Object.keys(sessions) });
  const turns = (id) => review.liveCounters().find((c) => c.id === id)?.turns;

  it('counts the turns of every engine with a side fork, pi included', () => {
    review.onTurnEnd({ sessionId: 'claude', engine: 'claude', toolIters: 1 });
    review.onTurnEnd({ sessionId: 'pi', engine: 'pi', toolIters: 2 });
    review.onTurnEnd({ sessionId: 'acp', engine: 'acp', toolIters: 2 });
    expect(turns('claude')).toBe(1);
    expect(turns('pi')).toBe(1);
    expect(review.liveCounters().map((c) => c.id)).not.toContain('acp');
  });

  it('skips what is not a turn of the conversation', () => {
    const before = turns('pi');
    for (const skip of ['noop', 'compact', 'isError', 'ephemeral', 'closing']) review.onTurnEnd({ sessionId: 'pi', engine: 'pi', [skip]: true });
    expect(turns('pi')).toBe(before);
  });
});
