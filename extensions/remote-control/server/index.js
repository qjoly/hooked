/*
 * The remote-control extension's lifecycle. The daemons are detached processes that outlive
 * hooked: start() reconciles them to `remoteControlProjects` (service only, as the boot did), and
 * every settings write reconciles again (in every deployment, as POST /api/settings did).
 * stop() kills them only when the extension was switched off: a reload of the extension leaves them
 * running, and the next start() recognizes them from the PID file.
 */
import { useRemoteControlContext, reconcileRemoteControl, stopAllDaemons } from './remoteControl.js';

let ctx = null;

export default {
  start(c) {
    ctx = c;
    useRemoteControlContext(c);
    if (c.service) reconcileRemoteControl(c.hookedSettings());
  },
  stop() {
    if (ctx && ctx.hookedSettings().extensions?.[ctx.id] === false) stopAllDaemons();
  },
  on: {
    'settings:changed': ({ keys }) => {
      if (keys.includes('remoteControlProjects')) reconcileRemoteControl(ctx.hookedSettings());
    },
  },
};
