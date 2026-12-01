/*
 * The Digest extension's lifecycle: the daily scheduler, in the service only.
 */
import { useDigestContext } from './digests.js';
import { startDigestScheduler, stopDigestScheduler } from './scheduler.js';

export default {
  start(ctx) {
    useDigestContext(ctx);
    if (ctx.service) startDigestScheduler(() => ctx.hookedSettings().digest);
  },
  stop() { stopDigestScheduler(); },
};
