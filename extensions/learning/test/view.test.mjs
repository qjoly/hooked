import { describe, it, expect, afterAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-learned-view-'));
process.env.HOOKED_LEARNED_DIR = TMP;
const lib = await import('../server/library.js');
const { learningView, learningViewAction, ago } = await import('../server/view.js');
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const MANIFEST = JSON.parse(fs.readFileSync(new URL('../extension.json', import.meta.url), 'utf8'));
const skill = (name) => ({ op: 'create', name, description: `About ${name}.`, body: '- A rule.' });
const noLive = () => [];
const byTitle = (v, title) => v.children.findIndex((n) => n.type === 'section' && n.title.startsWith(title));
const listAfter = (v, title) => v.children[byTitle(v, title) + 1];

beforeEach(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
});

describe('learning view', () => {
  it('the page is declared as a desktop view', () => {
    expect(MANIFEST.desktop).toEqual({ view: 'view' });
  });

  it('an empty library says how skills come', () => {
    const v = learningView('', { live: noLive });
    expect(v.refresh).toBe(10);
    expect(listAfter(v, 'Live sessions').type).toBe('empty');
    expect(listAfter(v, 'Skills').type).toBe('empty');
    expect(byTitle(v, 'Archived')).toBe(-1);
  });

  it('lists skills, live sessions and archived skills with their actions', () => {
    lib.applyActions([skill('alpha'), skill('beta')]);
    lib.archiveSkill('beta');
    lib.setLocked('alpha', true);
    const live = () => [{ id: 'abcdef1234', cwd: '/x/proj', engine: 'claude', turns: 3, toolIters: 7, running: false, lastReviewAt: null }];
    const v = learningView('', { live });
    const sessions = listAfter(v, 'Live sessions').items;
    expect(sessions[0].title).toBe('proj · abcdef12');
    expect(sessions[0].actions.map((a) => a.label)).toEqual(['Open', 'Review now']);
    const skills = listAfter(v, 'Skills').items;
    expect(skills.map((s) => s.title)).toEqual(['alpha']);
    expect(skills[0].badges).toEqual([{ label: 'locked', tone: 'warn' }]);
    expect(skills[0].actions.map((a) => a.label)).toEqual(['Open', 'Unlock', 'Archive']);
    const archived = listAfter(v, 'Archived').items;
    expect(archived[0].actions.map((a) => a.label)).toEqual(['Open', 'Restore', 'Delete']);
    expect(archived[0].actions[2].action.confirm).toMatch(/beta/);
  });

  it('a skill page shows its text and a revert per write', () => {
    lib.applyActions([skill('alpha')]);
    const v = learningView('skill/alpha', { live: noLive });
    expect(v.children[0].actions.map((a) => a.label)).toEqual(['Back', 'Lock', 'Archive']);
    expect(v.children[2].value).toContain('About alpha.');
    const history = v.children[4].items;
    expect(history).toHaveLength(1);
    expect(history[0].actions.at(-1).action.body).toEqual({ op: 'revert', entry: expect.any(String) });
  });

  it('a missing skill page says so', () => {
    const v = learningView('skill/nope', { live: noLive });
    expect(v.children[1]).toEqual({ type: 'empty', text: 'This skill is gone.' });
  });

  it('buttons run the library ops', async () => {
    lib.applyActions([skill('alpha')]);
    expect(await learningViewAction({ op: 'lock', name: 'alpha' })).toEqual({ flash: 'Locked' });
    expect(lib.listLearned().locked).toEqual(['alpha']);
    expect(await learningViewAction({ op: 'archive', name: 'alpha' })).toEqual({ flash: 'Archived', view: '' });
    expect(lib.listLearned().archived.map((s) => s.name)).toEqual(['alpha']);
    expect(await learningViewAction({ op: 'restore', name: 'gone' })).toEqual({ error: 'no such skill' });
    expect(await learningViewAction({ op: 'nope' })).toEqual({ error: 'unknown op' });
  });

  it('a review answers at once, or with the reason it cannot start', async () => {
    const started = await learningViewAction({ op: 'review', id: 's1' }, { review: () => new Promise(() => {}) });
    expect(started).toEqual({ flash: 'Review started' });
    const refused = await learningViewAction({ op: 'review', id: 's1' }, { review: async () => { throw new Error('a review of this session is already running'); } });
    expect(refused).toEqual({ error: 'a review of this session is already running' });
  });

  it('times read as ages', () => {
    const now = Date.parse('2026-12-15T12:00:00Z');
    expect(ago('2026-12-15T11:59:30Z', now)).toBe('just now');
    expect(ago('2026-12-15T11:30:00Z', now)).toBe('30 min ago');
    expect(ago('2026-12-15T09:00:00Z', now)).toBe('3 h ago');
    expect(ago('2026-12-13T12:00:00Z', now)).toBe('2 d ago');
  });
});
