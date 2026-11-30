/*
 * The GitHub extension's API:
 *   /api/github                GET  the page's overview (notifications, issues, PRs)
 *   /api/github/repo           GET  the open PRs of one repo
 *   /api/github/notifications  POST mark notification threads as done
 *   /api/github/pr-watch       POST watch / unwatch / list (the watch_pull_request tools; the core's
 *                              /api/pr-watch forwards here)
 * The PR / issue / run viewers of the session dock stay in the core (/api/github/detail, diff, run,
 * approve, close, review): static routes, which win over this extension's.
 */
import { useGithubContext } from './server/ctx.js';
import { githubOverview, githubRepoPrs, markNotificationsDone } from './server/github.js';
import { watchPullRequest, unwatchPullRequest, listPrWatches } from './server/prWatch.js';

export default (ctx) => {
  useGithubContext(ctx);
  const json = (data, status = 200) => ctx.json(data, { status });
  const query = (request) => new URL(request.url).searchParams;
  return {
    '': {
      async GET(request) {
        try {
          return json(await githubOverview({ refresh: query(request).has('refresh') }));
        } catch (e) {
          return json({ error: e.message || String(e) }, 502);
        }
      },
    },
    repo: {
      async GET(request) {
        const q = query(request);
        try {
          return json(await githubRepoPrs(q.get('repo'), { refresh: q.has('refresh') }));
        } catch (e) {
          return json({ error: e.message || String(e) }, 502);
        }
      },
    },
    // Body { ids: [threadId…] } → { ok, done: [threadId…], error }. A GitHub failure on some threads
    // is reported in `error`, not thrown, so a throw here can only mean malformed ids.
    notifications: {
      async POST(request) {
        let result;
        try {
          result = await markNotificationsDone((await ctx.readJson(request))?.ids);
        } catch (e) {
          return ctx.fail(400, e.message);
        }
        const { done, error } = result;
        return done.length || !error ? ctx.ok({ done, error }) : ctx.fail(502, error);
      },
    },
    'pr-watch': {
      async POST(request) {
        const { op, id: rawId, launchKey, url } = (await ctx.readJson(request)) || {};
        const id = rawId || ctx.sessionIdForLaunchKey(launchKey);
        if (!id) return json({ error: 'only a session driven by hooked can watch a pull request' }, 400);
        try {
          if (op === 'watch') return json({ ok: true, ...(await watchPullRequest(id, url)) });
          if (op === 'unwatch') return json({ ok: true, removed: unwatchPullRequest(id, url) });
          if (op === 'list') return json({ ok: true, urls: listPrWatches(id) });
          return json({ error: 'op must be watch, unwatch or list' }, 400);
        } catch (e) {
          return json({ error: e.message || String(e) }, 400);
        }
      },
    },
  };
};
