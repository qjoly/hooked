import { describe, it, expect } from 'vitest';
import { toolSignature, trackToolResult, LOOP_LIMIT } from '../src/lib/loopGuard.js';

const run = (calls) => {
  let guard = null;
  let stuckAt = -1;
  calls.forEach((c, i) => {
    const r = trackToolResult(guard, c);
    guard = r.guard;
    if (r.stuck && stuckAt < 0) stuckAt = i;
  });
  return stuckAt;
};
const fail = (code) => ({ name: 'codemode', sig: toolSignature('codemode', { code }), isError: true });

describe('loop guard on the Claude stream', () => {
  it('marks the session stuck after identical failing tool results', async () => {
    const { trackClaudeTools } = await import('../server/agent.js');
    const st = { id: 'not-live', toolSigs: new Map(), loopGuard: null, stuck: null };
    for (let i = 0; i < LOOP_LIMIT; i++) {
      const id = 'tu' + i;
      trackClaudeTools(st, { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'gh repo list' } }] } });
      trackClaudeTools(st, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'boom' }] } });
      if (i < LOOP_LIMIT - 1) expect(st.stuck).toBeNull();
    }
    expect(st.stuck).toMatchObject({ tool: 'Bash', count: LOOP_LIMIT });
    expect(st.toolSigs.size).toBe(0);
  });
});

describe('loop guard', () => {
  it('ignores key order in the input', () => {
    expect(toolSignature('t', { a: 1, b: { c: 2, d: 3 } })).toBe(toolSignature('t', { b: { d: 3, c: 2 }, a: 1 }));
    expect(toolSignature('t', { a: 1 })).not.toBe(toolSignature('u', { a: 1 }));
  });

  it(`trips after ${LOOP_LIMIT} identical failures in a row`, () => {
    expect(run(Array(LOOP_LIMIT).fill(fail('x')))).toBe(LOOP_LIMIT - 1);
    expect(run(Array(LOOP_LIMIT - 1).fill(fail('x')))).toBe(-1);
  });

  it('starts over on a success or a different call', () => {
    const ok = { name: 'codemode', sig: toolSignature('codemode', { code: 'x' }), isError: false };
    expect(run([fail('x'), fail('x'), ok, fail('x'), fail('x'), fail('x')])).toBe(-1);
    expect(run([fail('x'), fail('x'), fail('y'), fail('x'), fail('x'), fail('x')])).toBe(-1);
  });
});
