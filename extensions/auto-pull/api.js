/*
 * /api/auto-pull: GET → { last }, the report of the last pass (null before the first one);
 * POST → pulls now (whatever `autoPullProjects` says) and returns the report.
 */
import { useAutoPullContext, pullCheckoutsNow, lastAutoPull } from './server/autoPull.js';

export default (ctx) => {
  useAutoPullContext(ctx);
  return {
    '': {
      GET: () => ctx.json({ last: lastAutoPull() }),
      async POST() {
        try { return ctx.ok(await pullCheckoutsNow()); } catch (e) { return ctx.fail(500, e.message || String(e)); }
      },
    },
  };
};
