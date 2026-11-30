/*
 * /api/warmup. GET → the day's planned windows and why the scheduler is (not) about to ping right
 * now. POST → pings immediately, bypassing the "window already open" guard, so the premise can be
 * checked by hand: watch the 5 h gauge's reset time move.
 */
import { useWarmupContext, warmupStatus, runWarmupNow } from './server/warmup.js';

export default (ctx) => {
  useWarmupContext(ctx);
  return {
    '': {
      GET: () => ctx.json(warmupStatus()),
      async POST() {
        try {
          return ctx.json({ ok: true, ...(await runWarmupNow()) }); // jpost() gates on a top-level ok
        } catch (e) {
          return ctx.fail(500, e.message || String(e));
        }
      },
    },
  };
};
