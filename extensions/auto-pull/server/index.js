/*
 * The auto-pull extension's lifecycle: the 10-minute loop, in the service only. Each tick reads
 * settings.json's `autoPullProjects`, so the switch in the settings section applies at once.
 */
import { useAutoPullContext, startAutoPull, stopAutoPull } from './autoPull.js';

export default {
  start(ctx) {
    useAutoPullContext(ctx);
    if (ctx.service) startAutoPull();
  },
  stop() { stopAutoPull(); },
};
