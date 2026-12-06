/*
 * The "Copy resume command" line, built on the server from the session's engine
 * (sessionResumeCommand, `resumeCommand(s, provider)` hooks).
 *
 * The QUOTING is what matters: the path is a real folder of the user's, so spaces and apostrophes
 * happen, and a badly quoted command pasted in a terminal does worse than nothing.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-resume-'));
process.env.HOOKED_DATA_DIR = TMP;

let resumeCommand;
beforeAll(async () => {
  const settings = await import('../server/settings.js');
  settings.writeSettings({
    providers: {
      pi: 'on',
      bridge: { engine: 'pi', enabled: 'on', agentDir: '~/.pi-bridge', args: ['-e', 'npm:pi-claude-bridge@1'] },
      vibe: { engine: 'acp', enabled: 'on', command: 'vibe-acp' },
    },
  });
  ({ sessionResumeCommand: resumeCommand } = await import('../server/providers.js'));
});
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

describe('resumeCommand (Claude, a session that names no provider)', () => {
  it('builds a cd + resume pair', () => {
    expect(resumeCommand({ id: 'abc-123', project: '/Users/q/code' }))
      .toBe("cd '/Users/q/code' && claude --resume=abc-123");
  });

  it('quotes a path containing spaces', () => {
    expect(resumeCommand({ id: 'x', project: '/tmp/mon projet' }))
      .toBe("cd '/tmp/mon projet' && claude --resume=x");
  });

  it('survives an apostrophe in the path', () => {
    // POSIX idiom: close the quote, escape the apostrophe, reopen
    expect(resumeCommand({ id: 'x', project: "/tmp/l'ete" }))
      .toBe("cd '/tmp/l'\\''ete' && claude --resume=x");
  });

  it('falls back to cwd when project is absent', () => {
    expect(resumeCommand({ id: 'x', cwd: '/srv' })).toBe("cd '/srv' && claude --resume=x");
  });

  it('drops the cd when no directory is known', () => {
    expect(resumeCommand({ id: 'x' })).toBe('claude --resume=x');
  });

  it('returns nothing without a session id', () => {
    for (const junk of [null, undefined, {}, { project: '/tmp' }]) {
      expect(resumeCommand(junk)).toBeNull();
    }
  });
});

describe('resumeCommand of other engines', () => {
  it('opens a pi session by its file', () => {
    expect(resumeCommand({ id: 'x', provider: 'pi', engine: 'pi', file: '/s/a b.jsonl', project: '/p' }))
      .toBe("cd '/p' && pi --session '/s/a b.jsonl'");
  });

  it('brings a pi provider\'s profile and extensions along', () => {
    expect(resumeCommand({ id: 'x', provider: 'bridge', engine: 'pi', file: '/s/x.jsonl' }))
      .toBe(`PI_CODING_AGENT_DIR=${path.join(os.homedir(), '.pi-bridge')} pi -e npm:pi-claude-bridge@1 --session /s/x.jsonl`);
  });

  it('has none for an agent that only resumes through hooked', () => {
    expect(resumeCommand({ id: 'x', provider: 'vibe', engine: 'acp', project: '/p' })).toBeNull();
  });
});
