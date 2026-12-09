import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { toolSideQuest } from '../../../server/util.js';

const require = createRequire(import.meta.url);
const [tool] = require('../tools.cjs')().tools;

describe('suggest_session', () => {
  it('accepts a quest and tells the session to carry on', () => {
    expect(tool.run({ title: 't', prompt: 'look at x' })).toMatchObject({ ok: true });
  });

  it('rejects an empty prompt or a relative cwd', () => {
    expect(tool.run({ title: 't', prompt: ' ' })).toHaveProperty('error');
    expect(tool.run({ title: 't', prompt: 'p', cwd: 'rel/dir' })).toHaveProperty('error');
  });

  it('keeps the title short', () => {
    expect(tool.run({ title: 'x'.repeat(121), prompt: 'p' })).toHaveProperty('error');
    expect(tool.run({ title: ' ', prompt: 'p' })).toHaveProperty('error');
  });
});

describe('toolSideQuest', () => {
  it('reads the call under the Claude and pi names', () => {
    for (const name of ['mcp__hooked__suggest_session', 'hooked_suggest_session']) {
      expect(toolSideQuest(name, { title: 'Flaky', prompt: 'p', why: 'w' }, '/repo'))
        .toEqual({ title: 'Flaky', prompt: 'p', why: 'w', cwd: '/repo' });
    }
  });

  it('keeps an absolute cwd, falls back to the caller for a relative one', () => {
    expect(toolSideQuest('suggest_session', { prompt: 'p', cwd: '/other' }, '/repo').cwd).toBe('/other');
    expect(toolSideQuest('suggest_session', { prompt: 'p', cwd: 'x' }, '/repo').cwd).toBe('/repo');
  });

  it('titles an untitled quest from the prompt', () => {
    expect(toolSideQuest('suggest_session', { prompt: 'first line\nsecond' }, null).title).toBe('first line');
  });

  it('ignores other tools and empty prompts', () => {
    expect(toolSideQuest('mcp__hooked__start_session', { prompt: 'p' }, null)).toBeNull();
    expect(toolSideQuest('suggest_session', { prompt: '' }, null)).toBeNull();
  });
});
