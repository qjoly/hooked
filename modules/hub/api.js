/*
 * /api/hub/* (src/routes/api/hub/…/+server.js re-export these). 404 while the module or the
 * multiMachine feature flag is off (gated reads the manifest's `flag`).
 */
import { json } from '@sveltejs/kit';
import { gated, gatedFlag } from '#lib/server/modules.js';
import { flagOn } from '#lib/featureFlags.js';
import { readSettings } from '#server/settings.js';
import { sessionIdForLaunchKey } from '#server/agent.js';
import { fail, readJson } from '#lib/server/respond.js';
import { authMode, canManageCredentials, clientAddressOf, rateKeyOf } from '#server/auth.js';
import { listNodes } from './server/hub.js';
import { tunnelRoutes, addNode, revokeNode, validNodeId, transportFor, crossNodeGranted, setCrossNode } from './server/nodes.js';
import { crossRequest } from './server/cross.js';
import { recordCall, listJournal } from './server/journal.js';
import { createCode, listCodes, cancelCode, enroll } from './server/enroll.js';

const NO_STORE = { 'Cache-Control': 'no-store' };

// Managing machines (enrolment codes, revocation) is the owner's, like device tokens: the signed-in
// user, or with auth off a loopback caller (server/auth.js: canManageCredentials).
const owner = (event) => canManageCredentials({ mode: authMode(), principal: event.locals?.principal, clientAddress: clientAddressOf(event) });
const notOwner = () => fail(403, 'managing machines needs the signed-in owner (or, with auth off, a request from this machine)');

// The origin the browser used to reach us, through a reverse proxy if any.
function publicOrigin(event) {
  const h = event.request.headers;
  const first = (v) => String(v || '').split(',')[0].trim();
  const proto = first(h.get('x-forwarded-proto')) || event.url.protocol.replace(/:$/, '');
  const host = first(h.get('x-forwarded-host')) || h.get('host') || event.url.host;
  return `${proto}://${host}`;
}

// GET /api/hub/nodes: the machines this hub knows. With multiMachineDrive on, each carries its
// cross-node grant (`crossNode`), and a node holding that grant may list them too (its agent tools:
// list_machines); a node without it is refused, also with auth off.
export const GET = gated('hub', (event) => {
  const nodes = listNodes();
  if (!flagOn(readSettings(), 'multiMachineDrive')) return json({ nodes });
  const p = event.locals?.principal;
  if (p?.kind === 'node' || /^Bearer\s+hkn_/i.test(event.request.headers.get('authorization') || '')) {
    if (!(p?.kind === 'node' && p.scopes?.includes('cross-node'))) return fail(403, 'node credentials only open the tunnel');
    return json({ nodes });
  }
  return json({ nodes: nodes.map((n) => ({ ...n, crossNode: crossNodeGranted(n.id) })) });
});

// DELETE /api/hub/nodes?id=<node id>: revoke a machine (owner only). Its channel closes, its token
// stops working, and its sessions leave the list once the aggregation hears of it.
export const nodesDELETE = gated('hub', (event) => {
  if (!owner(event)) return notOwner();
  const id = event.url.searchParams.get('id');
  if (!id) return fail(400, 'id required');
  if (!revokeNode(id)) return fail(404, 'no such machine');
  return json({ ok: true });
});

// GET /api/hub/enroll-codes: the pending enrolment codes, [{ id, label, expiresAt }] (never the code).
export const enrollCodesGET = gated('hub', (event) => {
  if (!owner(event)) return notOwner();
  return json({ ok: true, codes: listCodes() }, { headers: NO_STORE });
});

// POST /api/hub/enroll-codes { label? } → { ok, code, expiresAt, hubUrl }: the clear code, once.
export const enrollCodesPOST = gated('hub', async (event) => {
  if (!owner(event)) return notOwner();
  const body = (await readJson(event.request)) || {};
  try {
    const c = createCode({ label: body.label });
    return json({ ok: true, id: c.id, code: c.code, label: c.label, expiresAt: c.expiresAt, hubUrl: publicOrigin(event) }, { headers: NO_STORE });
  } catch (e) {
    return fail(429, e.message || String(e));
  }
});

// DELETE /api/hub/enroll-codes?id=<code id>: cancel a pending code.
export const enrollCodesDELETE = gated('hub', (event) => {
  if (!owner(event)) return notOwner();
  const id = event.url.searchParams.get('id');
  if (!id) return fail(400, 'id required');
  if (!cancelCode(id)) return fail(404, 'no such code');
  return json({ ok: true });
});

// POST /api/hub/enroll { code, nodeId, label? } → { ok, nodeId, token }. Public (exempt from the
// guard in server/auth.js): the one-time code is the credential. 400 bad body or id, 401 unknown /
// expired / used code, 409 node id taken (the code stays usable), 429 too many failures.
export const enrollPOST = gated('hub', async (event) => {
  const body = await readJson(event.request);
  const r = enroll(body, { ip: rateKeyOf(event), addNode, idOk: validNodeId });
  return json(r.body, { status: r.status, headers: { ...NO_STORE, ...(r.headers || {}) } });
});

// The tunnel (protocol in README.md). Every route authenticates the node itself (bearer token +
// X-Hooked-Node), whatever the auth mode: a user or device credential gets nothing here.
// GET /api/hub/tunnel: the node's SSE channel.
export const tunnelGET = gated('hub', ({ request }) => tunnelRoutes.tunnel(request));
// POST /api/hub/tunnel/<reqId>: a response, body streamed.
export const tunnelResponsePOST = gated('hub', ({ request, params }) => tunnelRoutes.response(request, params.reqId));
// GET /api/hub/tunnel/<reqId>/body: a request body too big for the `req` event.
export const tunnelBodyGET = gated('hub', ({ request, params }) => tunnelRoutes.body(request, params.reqId));
// POST /api/hub/tunnel/<reqId>/chunk?seq=n[&end=1]: a response in chunks (no streamed upload).
export const tunnelChunkPOST = gated('hub', ({ request, params, url }) => tunnelRoutes.chunk(request, params.reqId, url.searchParams));
// POST /api/hub/tunnel/probe: does a streamed upload get through as it is sent?
export const tunnelProbePOST = gated('hub', ({ request }) => tunnelRoutes.probe(request));
// POST /api/hub/tunnel/leave: the node revokes itself (bearer node token + X-Hooked-Node).
export const tunnelLeavePOST = gated('hub', ({ request }) => tunnelRoutes.leave(request));

// ─── V2: agent tools across machines (multiMachineDrive) ─────────────────────────────────────

// /api/hub/cross/<machine>/api/<path>: a machine's API for an agent tool, this hub's or a node's
// with the cross-node grant (server/cross.js). Journaled.
const cross = gatedFlag('hub', 'multiMachineDrive', (event) => crossRequest(event, { transportFor, record: recordCall, sessionIdForKey: sessionIdForLaunchKey }));
export { cross as crossGET, cross as crossHEAD, cross as crossPOST, cross as crossPUT, cross as crossPATCH, cross as crossDELETE };

// POST /api/hub/nodes/cross-node { id, on }: grant (or withdraw) a node the right to reach the other
// machines with its agent tools. Owner only.
export const crossNodePOST = gatedFlag('hub', 'multiMachineDrive', async (event) => {
  if (!owner(event)) return notOwner();
  const body = (await readJson(event.request)) || {};
  if (typeof body.id !== 'string' || !body.id) return fail(400, 'id required');
  if (typeof body.on !== 'boolean') return fail(400, 'on must be true or false');
  const r = setCrossNode(body.id, body.on);
  if (!r) return fail(404, 'no such tunnel machine');
  return json({ ok: true, ...r });
});

// GET /api/hub/journal?limit= → { ok, entries: [{ at, caller, machine, method, path, status }] },
// newest first. Owner only. Never a body (server/journal.js).
export const journalGET = gatedFlag('hub', 'multiMachineDrive', (event) => {
  if (!owner(event)) return notOwner();
  return json({ ok: true, entries: listJournal(event.url.searchParams.get('limit')) }, { headers: NO_STORE });
});
