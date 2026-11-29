/*
 * /api/hub/* (src/routes/api/hub/…/+server.js re-export these). 404 while the module or the
 * multiMachine feature flag is off (gated reads the manifest's `flag`).
 */
import { json } from '@sveltejs/kit';
import { gated } from '#lib/server/modules.js';
import { fail, readJson } from '#lib/server/respond.js';
import { authMode, canManageCredentials, clientAddressOf, rateKeyOf } from '#server/auth.js';
import { listNodes } from './server/hub.js';
import { tunnelRoutes, addNode, revokeNode, validNodeId } from './server/nodes.js';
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

// GET /api/hub/nodes: the machines this hub knows.
export const GET = gated('hub', () => json({ nodes: listNodes() }));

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
