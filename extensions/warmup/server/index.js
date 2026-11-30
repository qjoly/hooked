/*
 * The warmup extension's lifecycle: the one-minute tick, in every deployment, as before the
 * extension (it is a no-op until `warmup.enabled`, and every tick reads the settings).
 */
import { useWarmupContext, startWarmupScheduler, stopWarmupScheduler } from './warmup.js';

export default {
  start(ctx) {
    useWarmupContext(ctx);
    startWarmupScheduler();
  },
  stop() { stopWarmupScheduler(); },
};
