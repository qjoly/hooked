/*
 * /api/che/* (src/routes/api/che/…/+server.js re-export these). 404 while the module or the
 * cheWorkspaces feature flag is off (gated reads the manifest's `flag`).
 *
 * Creating and removing workspaces is a write (a drive token or the owner); the configuration is
 * the owner's, like the machines (server/auth.js: canManageCredentials).
 */
import { json } from '@sveltejs/kit';
import { gated } from '#lib/server/modules.js';
import { fail, readJson } from '#lib/server/respond.js';
import { authMode, canManageCredentials, clientAddressOf } from '#server/auth.js';
import { controller, effectiveConfig } from './server/index.js';
import { saveConfig } from './server/config.js';

const NO_STORE = { 'Cache-Control': 'no-store' };
const owner = (event) => canManageCredentials({ mode: authMode(), principal: event.locals?.principal, clientAddress: clientAddressOf(event) });

// What the page shows of the config: everything but nothing secret (there is nothing secret in it).
function configView() {
  const { problem, ...cfg } = effectiveConfig();
  return { ...cfg, problem };
}

// GET /api/che/workspaces → { ok, workspaces, config }
export const GET = gated('che', () => json({ ok: true, workspaces: controller().list(), config: configView() }, { headers: NO_STORE }));

// POST /api/che/workspaces { repo, branch?, devfile?, prompt, model?, provider?, mode?, label? }
//   → { ok, workspace } | 400 bad request | 409 not configured | 429 too many | 502 Kubernetes refused
export const POST = gated('che', async (event) => {
  const body = await readJson(event.request);
  const r = await controller().create(body);
  if (r.error) return fail(r.status || 400, r.error);
  return json({ ok: true, workspace: r.workspace });
});

// DELETE /api/che/workspaces?id= : delete the workspace, revoke its machine.
export const DELETE = gated('che', async (event) => {
  const id = event.url.searchParams.get('id');
  if (!id) return fail(400, 'id required');
  if (!(await controller().remove(id))) return fail(404, 'no such workspace');
  return json({ ok: true });
});

// GET /api/che/config, POST /api/che/config { namespace?, image?, hubUrl?, … } (owner only).
export const configGET = gated('che', (event) => {
  if (!owner(event)) return fail(403, 'the Che configuration is the owner\'s');
  return json({ ok: true, config: configView() }, { headers: NO_STORE });
});
export const configPOST = gated('che', async (event) => {
  if (!owner(event)) return fail(403, 'the Che configuration is the owner\'s');
  const body = (await readJson(event.request)) || {};
  const r = saveConfig(body);
  if (r.error) return fail(400, r.error);
  controller().tick().catch(() => {});
  return json({ ok: true, config: configView() });
});
