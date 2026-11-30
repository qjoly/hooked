/*
 * The auto-tags extension's lifecycle. The loop follows the `autoTags` setting: started with the
 * service (as the boot did), and on every settings write that touches it (every deployment, as
 * POST /api/settings did). `suggestTags` answers the core's manual suggestion (Edit tags → Suggest).
 */
import { useAutoTagsContext, applyAutoTagSetting, autoTagSession } from './autoTags.js';

let ctx = null;

export default {
  start(c) {
    ctx = c;
    useAutoTagsContext(c);
    if (c.service) applyAutoTagSetting(c.hookedSettings());
  },
  stop() { applyAutoTagSetting({ autoTags: false }); },
  suggestTags: (sessionId) => autoTagSession(sessionId),
  on: {
    'settings:changed': ({ keys }) => { if (keys.includes('autoTags')) applyAutoTagSetting(ctx.hookedSettings()); },
  },
};
