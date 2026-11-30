/*
 * /api/incidents. Read only:
 *   GET                    what the connection can do and for whom ({ available, reason?, writable, me, scopes })
 *   GET ?scope=<key>&after → one page of a list ({ incidents, total, cursor })
 *   GET ?id=<id>           one incident in detail
 * The writes (merge, pin, roles) stay in the desktop app for now.
 */
import { incidentStatus, listIncidents, showIncident } from './server/incidents.js';

export default (ctx) => ({
  '': {
    async GET(request) {
      const q = new URL(request.url).searchParams;
      try {
        if (q.get('id')) return ctx.json({ incident: await showIncident(q.get('id')) });
        if (q.get('scope')) {
          await incidentStatus(); // who "Mine" is about
          return ctx.json(await listIncidents({ scope: q.get('scope'), after: q.get('after') }));
        }
        return ctx.json(await incidentStatus({ refresh: q.has('refresh') }));
      } catch (e) {
        return ctx.json({ error: e.message || String(e) }, { status: 502 });
      }
    },
  },
});
