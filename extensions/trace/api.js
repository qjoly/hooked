/*
 * /api/trace: GET ?id= → the session's spans ({ turns }); GET ?id=&tool=<tool_use_id> → that call's
 * input and result. Each engine rebuilds them from its own store (the transcript for Claude, the
 * session file for pi, the journal for an ACP agent), through its `trace` / `toolDetail` (core).
 */
export default (ctx) => ({
  '': {
    GET(request) {
      const q = new URL(request.url).searchParams;
      const id = q.get('id');
      const tool = q.get('tool');
      if (!id) return ctx.fail(400, 'id required');
      const s = ctx.findSessionAny(id);
      if (!s || !s.file) return ctx.fail(404, 'session not found');
      const eng = ctx.engineForSession(s);
      if (!tool) return ctx.json(typeof eng?.trace === 'function' ? eng.trace(s) : { turns: [] });
      const d = typeof eng?.toolDetail === 'function' ? eng.toolDetail(s, tool) : null;
      return d ? ctx.json(d) : ctx.fail(404, 'tool call not found');
    },
  },
});
