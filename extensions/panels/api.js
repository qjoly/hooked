/*
 * /api/panels (the core forwards /api/panel, which the desktop app calls). GET → { panels }. POST: `show` / `close` come from the show_panel tool (keyed by the
 * caller's launch key); `send` and `error` come from the desktop app: a click on a panel action, a
 * script error it saw. The desktop app listens to the `showPanel` / `closePanel` events.
 */
import { usePanelsContext, closePanel, listPanels, reportPanelError, sendFromPanel, showPanel } from './server/panels.js';

export default (ctx) => {
  usePanelsContext(ctx);
  const json = (data, status = 200) => ctx.json(data, { status });
  return {
    '': {
      GET: () => json({ panels: listPanels() }),
      async POST(request) {
        const body = await ctx.readJson(request);
        if (!body) return json({ error: 'invalid request' }, 400);
        if (body.op === 'send') {
          const r = await sendFromPanel(body.session || null, body.id, { label: body.label, value: body.value });
          return r.error ? json({ error: r.error }, r.code) : json({ ok: true });
        }
        if (body.op === 'error') {
          return reportPanelError(body.session || null, body.id, body.rev, body.message)
            ? json({ ok: true })
            : json({ error: 'unknown panel or empty message' }, 404);
        }
        const session = ctx.sessionIdForLaunchKey(body.launchKey) || null;
        if (body.op === 'close') {
          const id = body.id || 'panel';
          if (!closePanel(session, id)) return json({ error: `no panel "${id}"` }, 404);
          ctx.broadcast('closePanel', { panel: { id, session, closed: true } });
          return json({ ok: true });
        }
        if (!ctx.hookedSettings().featureFlags?.showPanels) return json({ error: 'the showPanels feature flag is off in hooked settings' }, 403);
        const r = showPanel(session, body.input);
        if (r.error) return json({ error: r.error }, 400);
        ctx.broadcast('showPanel', { panel: r.panel });
        return json({ ok: true, id: r.panel.id, rev: r.panel.rev, session, previousError: r.previousError });
      },
    },
  };
};
