// GET /api/desk-panel → { source, panels: [{ address, url, status, error }] }.
import { useDeskPanelContext, panelsStatus, SOURCE } from './server/push.js';

export default (ctx) => {
  useDeskPanelContext(ctx);
  return { '': { GET: () => ctx.json({ source: SOURCE, panels: panelsStatus() }) } };
};
