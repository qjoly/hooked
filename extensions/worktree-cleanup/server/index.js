/*
 * The worktree-cleanup extension's lifecycle: the hourly pass (first one 5 minutes after start, so
 * resumed sessions count as live), in the service only, plus a pass 20 s after an archive.
 */
import { useCleanupContext, startWorktreeCleanup, stopWorktreeCleanup, onArchived } from './cleanup.js';

export default {
  start(ctx) {
    useCleanupContext(ctx);
    if (ctx.service) startWorktreeCleanup();
  },
  stop() { stopWorktreeCleanup(); },
  on: { 'session:archived': () => onArchived() },
};
