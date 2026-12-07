import { launchSession } from '#lib/server/core.js';
import { ok, fail, toPromise, readJson } from '#lib/server/respond.js';

export async function POST({ request }) {
  const body = await readJson(request);
  if (!body) return fail(400, 'invalid request');
  const { err, info } = await toPromise((cb) => launchSession(body, cb));
  // `authRequired`: the agent is signed out, the dashboard opens Accounts.
  if (err) return fail(err.code === 400 ? 400 : 502, err.message || String(err), err.authRequired ? { authRequired: true } : {});
  return ok(info);
}
