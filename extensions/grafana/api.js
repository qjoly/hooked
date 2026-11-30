/*
 * /api/grafana routes.
 *   show      POST { spec, launchKey } from the show_query tool: opens the window on every dashboard
 *             (and the native apps' `showQuery` event).
 *   query     POST spec → { data } (re-run through mcp-gateway), 401 { login } before a sign-in.
 *   result    GET ?session=&agent=&id= → a Grafana query a session made, read from its transcript.
 *   login     GET ?proto= → { url } to sign hooked in to mcp-gateway (OAuth, PKCE).
 *   callback  GET, the OAuth redirect: an HTML page that closes itself.
 *   status    GET → { connected, url }.
 */
import { useGatewayDir, runQuery, loginUrl, finishLogin, status } from './server/gateway.js';
import { useQueryContext, readQueryResult } from './server/queryResult.js';

const page = (msg) => new Response(
  `<!doctype html><meta charset="utf-8"><title>hooked</title><body style="font:15px system-ui;padding:40px">${msg}</body>`,
  { headers: { 'content-type': 'text/html; charset=utf-8' } });
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export default (ctx) => {
  useGatewayDir(ctx.hookedDir);
  useQueryContext(ctx);
  const json = (data, status = 200) => ctx.json(data, { status });
  return {
    show: {
      async POST(request) {
        const { spec, launchKey } = (await ctx.readJson(request)) || {};
        if (!spec?.query || !spec?.datasource) return json({ error: 'datasource and query are required' }, 400);
        const session = ctx.sessionIdForLaunchKey(launchKey);
        ctx.broadcast('showQuery', { spec, session }); // the desktop and Android apps
        ctx.openWindow({ spec, session }, { session });
        return json({ ok: true });
      },
    },
    query: {
      async POST(request) {
        try {
          return json({ data: await runQuery(await request.json()) });
        } catch (e) {
          return json({ error: e.message || String(e), login: !!e.login }, e.login ? 401 : 502);
        }
      },
    },
    result: {
      GET(request) {
        const q = new URL(request.url).searchParams;
        const r = readQueryResult(q.get('session') || '', q.get('agent') || '', q.get('id') || '');
        return r ? json(r) : json({ error: 'Query not found' }, 404);
      },
    },
    login: {
      async GET(request) {
        // The callback goes back to where the dashboard is viewed from. adapter-node assumes https
        // when ORIGIN is unset, so the browser says which protocol it uses; the host is the request's.
        try {
          const url = new URL(request.url);
          const proto = url.searchParams.get('proto') === 'https' ? 'https' : 'http';
          const host = request.headers.get('host') || url.host;
          return json({ url: await loginUrl(`${proto}://${host}/api/grafana/callback`) });
        } catch (e) {
          return json({ error: e.message || String(e) }, 502);
        }
      },
    },
    callback: {
      async GET(request) {
        const q = new URL(request.url).searchParams;
        if (q.get('error')) return page(`Sign-in refused: ${esc(q.get('error_description') || q.get('error'))}`);
        try {
          await finishLogin(q.get('state') || '', q.get('code') || '');
          return page('hooked is connected to mcp-gateway. You can close this tab.<script>window.close()</script>');
        } catch (e) {
          return page(esc(e.message || String(e)));
        }
      },
    },
    status: { GET: () => json(status()) },
  };
};
