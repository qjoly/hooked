/*
 * hook.cjs truncates the prompt, message and plan it records. A UTF-16 cut can split an emoji, and
 * the half left over serializes to a lone surrogate that the apps' JSON parsers reject, taking the
 * whole session detail with it.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HOOK = path.join(import.meta.dirname, '..', 'hook.cjs');

describe('hook.cjs truncation', () => {
  it('never splits an emoji at the cut', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-hookcut-'));
    const prompt = 'x'.repeat(199) + '🟢 rest';
    execFileSync('node', [HOOK], {
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's', prompt }),
      env: { ...process.env, HOOKED_DATA_DIR: dataDir, PI_CODING_AGENT: '', HOOKED_SIDE_FORK: '' },
    });
    const line = fs.readFileSync(path.join(dataDir, 'events.jsonl'), 'utf8').trim();
    expect(line).not.toMatch(/\\ud[89ab]/i);
    expect(JSON.parse(line).prompt).toBe('x'.repeat(199) + '🟢');
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});
