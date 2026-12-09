/*
 * End of a pi turn (server/piAgent.js, agent_settled): turn:end has to get the reply's text, which
 * is where session schedules look for LOOP_COMPLETE and what turn-end notifications quote.
 */
import { describe, it, expect, beforeAll } from 'vitest';

process.env.HOOKED_FOLLOWUPS = '0';
let piHandleEvent;
beforeAll(async () => { ({ piHandleEvent } = await import('../server/piAgent.js')); });

describe('pi turn end', () => {
  it('reports the reply text at agent_settled', () => {
    const seen = [];
    const st = { busy: false, pendingAsk: null, stream: null };
    st.onTurnEnd = () => seen.push(st.lastProse);
    piHandleEvent(st, { type: 'turn_start' });
    piHandleEvent(st, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Done.\nLOOP' } });
    piHandleEvent(st, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.\nLOOP_COMPLETE' }] } });
    piHandleEvent(st, { type: 'agent_settled' });
    expect(seen).toEqual(['Done.\nLOOP_COMPLETE']);
    expect(st.busy).toBe(false);
    expect(st.stream).toBe(null);
  });
});
