/*
 * /api/universal-artifacts: GET ?id= → { artifacts: [{ slug, type, name, at, url }] }, the
 * artifacts the session created through artifacts_create / artifacts_update (the universal
 * artifacts server), oldest first. Any transcript can carry them: no capability gate.
 */
import { transcriptUniversalArtifacts } from './server/transcript.js';

export default (ctx) => ({
  '': {
    GET(request) {
      const id = new URL(request.url).searchParams.get('id');
      if (!id) return ctx.fail(400, 'id required');
      const s = ctx.findSessionAny(id);
      if (!s || !s.file) return ctx.fail(404, 'session not found');
      return ctx.json({ artifacts: transcriptUniversalArtifacts(s.file) });
    },
  },
});
