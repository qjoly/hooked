/*
 * /api/worktree-cleanup: GET → { last }, the report of the last pass (null before the first one);
 * POST → cleans up now with the current rules and returns the report.
 */
import { useCleanupContext, cleanupWorktreesNow, lastWorktreeCleanup } from './server/cleanup.js';

export default (ctx) => {
  useCleanupContext(ctx);
  return {
    '': {
      GET: () => ctx.json({ last: lastWorktreeCleanup() }),
      async POST() {
        try { return ctx.ok(await cleanupWorktreesNow()); } catch (e) { return ctx.fail(500, e.message || String(e)); }
      },
    },
  };
};
