/*
 * /api/digest. GET without `date` → the history index and the latest date. GET with `date` → that
 * digest (or { status: 'absent' } if never generated). POST { date?, force? } → starts the
 * generation (async); the client polls GET until the status is `done`, `partial` or `error`.
 * The agent tool get_digest calls this route; it stays in the core list of tools.
 */
import { useDigestContext, listDigests, readDigest, startGeneration, isValidDate, yesterdayLocal } from './server/digests.js';

export default (ctx) => {
  useDigestContext(ctx);
  return {
    '': {
      GET(request) {
        const date = new URL(request.url).searchParams.get('date');
        if (date) {
          if (!isValidDate(date)) return ctx.fail(400, 'invalid date');
          return ctx.json(readDigest(date) || { date, status: 'absent' });
        }
        const digests = listDigests();
        return ctx.json({ digests, latest: digests[0]?.date || null, yesterday: yesterdayLocal() });
      },
      async POST(request) {
        const body = await ctx.readJson(request);
        const date = (body && typeof body.date === 'string' && body.date) || yesterdayLocal();
        if (!isValidDate(date)) return ctx.fail(400, 'invalid date');
        try {
          return ctx.json({ ok: true, digest: startGeneration(date, { force: !!(body && body.force) }) });
        } catch (e) {
          return ctx.fail(500, e.message || String(e));
        }
      },
    },
  };
};
