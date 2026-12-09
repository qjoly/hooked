/*
 * /api/artifacts: GET ?id= → { artifacts: [{ url, title, at }] }, the claude.ai artifacts the
 * session handed to the user, oldest first. A session without the `artifacts` capability (its
 * transcript does not record them) has an empty list.
 */
import { transcriptArtifacts } from './server/transcript.js';

export default (ctx) => ({
  '': {
    GET(request) {
      const id = new URL(request.url).searchParams.get('id');
      if (!id) return ctx.fail(400, 'id required');
      const s = ctx.findSessionAny(id);
      if (!s || !s.file) return ctx.fail(404, 'session not found');
      return ctx.json({ artifacts: ctx.sessionCapabilities(s).artifacts ? transcriptArtifacts(s.file) : [] });
    },
  },
});
