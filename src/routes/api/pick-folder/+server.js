import { pickFolder } from '#lib/server/core.js';
import { ok, fail, toPromise, readJson } from '#lib/server/respond.js';

// Native OS folder dialog ({ dir } or { canceled }). Only the desktop app uses it (it runs on the
// same machine); the web UI browses folders in the page through /api/dirs.
export async function POST({ request }) {
  const body = (await readJson(request)) || {};
  const { err, info } = await toPromise((cb) => pickFolder(body.start, cb));
  if (err) return fail(err.code === 400 ? 400 : 502, err.message || String(err));
  return ok(info);
}
