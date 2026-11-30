import { json } from '@sveltejs/kit';
import { listWorktrees, removeWorktree, worktreeLocation, scanAllSessions, agentAlive, liveSessionCwds, callExtensionRoute } from '#lib/server/core.js';
import { ok, fail, readJson } from '#lib/server/respond.js';

// The Android app still reads the last cleanup / auto-pull reports here and runs them through
// `action`: forwarded to the extensions that own them (extensions/worktree-cleanup,
// extensions/auto-pull). Drop with the Android migration.
const COMPAT = { cleanup: 'worktree-cleanup', pull: 'auto-pull' };
const lastReport = async (id) => {
  const r = await callExtensionRoute(id, '');
  return r?.status === 200 ? r.data.last : null;
};

export async function GET({ url }) {
  const sessions = scanAllSessions().map((s) => ({ id: s.id, project: s.project, live: agentAlive(s.id) }));
  const worktrees = await listWorktrees({
    projects: sessions.map((s) => s.project),
    sessions,
    withPr: url.searchParams.get('pr') !== '0',
  });
  return json({ location: worktreeLocation(), worktrees, cleanup: await lastReport(COMPAT.cleanup), autoPull: await lastReport(COMPAT.pull) });
}

export async function POST({ request }) {
  const body = await readJson(request);
  if (COMPAT[body?.action]) {
    const r = await callExtensionRoute(COMPAT[body.action], '', { method: 'POST', body: {} });
    return r ? json(r.data, { status: r.status }) : fail(404, 'not found');
  }
  if (!body || body.action !== 'remove') return fail(400, 'unknown action');
  try {
    return ok(await removeWorktree(body.path, { force: body.force === true, liveCwds: liveSessionCwds() }));
  } catch (e) {
    if (e.dirty) return json({ ok: false, dirty: true, error: e.message });
    return fail(400, e.message || String(e));
  }
}
