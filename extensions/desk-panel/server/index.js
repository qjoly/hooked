/*
 * The desk panel extension's lifecycle: one socket per address of `deskPanel.urls`, in the
 * service only (a dev server next to it would push the same source twice).
 */
import { useDeskPanelContext, applyPanels, stopPanels } from './push.js';

let service = false;

export default {
  start(ctx) {
    useDeskPanelContext(ctx);
    service = ctx.service;
    if (service) applyPanels(ctx.settings()['deskPanel.urls']);
  },
  applySettings(values) {
    if (service) applyPanels(values['deskPanel.urls']);
  },
  stop() { stopPanels(); },
};
