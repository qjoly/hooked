/*
 * /api/remote-control: GET → { projects }, the per-project daemon status of
 * `remoteControlProjects` (is the daemon up? does the path still exist?). Read-only: the list is
 * edited through POST /api/settings.
 */
import { useRemoteControlContext, remoteControlStatus } from './server/remoteControl.js';

export default (ctx) => {
  useRemoteControlContext(ctx);
  return {
    '': {
      async GET() {
        const { info } = await ctx.toPromise((cb) => remoteControlStatus(ctx.hookedSettings(), (rows) => cb(null, rows)));
        return ctx.json({ projects: info || [] });
      },
    },
  };
};
