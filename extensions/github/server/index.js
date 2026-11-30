/*
 * The GitHub extension's lifecycle.
 *  - PR watch runs in every process: it only wakes the sessions this process drives, and reads
 *    `autoPrWatch` on every tick.
 *  - PR review tags follow `autoPrReviewTag`: started with the service, re-applied in any process
 *    when that setting changes (a lock file keeps two processes from polling at once).
 */
import { useGithubContext } from './ctx.js';
import { startPrWatch, stopPrWatch } from './prWatch.js';
import { applyPrReviewTagSetting, stopPrReviewTags } from './prReviewTags.js';

let ctx = null;

export default {
  start(c) {
    ctx = c;
    useGithubContext(c);
    startPrWatch();
    if (c.service) applyPrReviewTagSetting(c.hookedSettings());
  },
  stop() {
    stopPrWatch();
    stopPrReviewTags();
  },
  on: {
    'settings:changed': ({ keys }) => { if (keys.includes('autoPrReviewTag')) applyPrReviewTagSetting(ctx.hookedSettings()); },
  },
};
