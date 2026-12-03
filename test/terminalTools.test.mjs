/*
 * The Claude Code tools the CLI keeps off when an SDK launches it, though a terminal session has
 * them: driven sessions get them back through the environment, unless the user's profile says
 * otherwise.
 */
import { describe, it, expect } from 'vitest';
import { withTerminalTools } from '../server/agent.js';

describe('withTerminalTools', () => {
  it('turns Artifact and the task list on, keeping the rest of the environment', () => {
    const env = withTerminalTools({ PATH: '/usr/bin', HOME: '/home/me' });
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/me',
      CLAUDE_CODE_ARTIFACT: '1',
      CLAUDE_CODE_ENABLE_TODO_TOOLS: '1',
    });
  });

  it('leaves a value the profile sets alone', () => {
    const env = withTerminalTools({ CLAUDE_CODE_ARTIFACT: '0', CLAUDE_CODE_ENABLE_TODO_TOOLS: 'false' });
    expect(env.CLAUDE_CODE_ARTIFACT).toBe('0');
    expect(env.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('false');
  });

  it('does not touch the environment it is given', () => {
    const given = { PATH: '/usr/bin' };
    withTerminalTools(given);
    expect(given).toEqual({ PATH: '/usr/bin' });
  });
});
