/*
 * /api/hub/* (docs/extensions.md: `api.js` → /api/hub/<rest>). 404 `extension_off` while the hub
 * extension is off. The caller is the one the core's guard authenticated (ctx.principalOf):
 *
 *   nodes                 GET the machines; DELETE ?id= revoke one (owner)
 *   nodes/cross-node      POST { id, on }: a machine's agents may reach the others (owner, multiMachineDrive)
 *   enroll-codes          GET pending codes, POST { label? } a new one, DELETE ?id= (owner)
 *   enroll                POST { code, nodeId, label? }: public, the one-time code is the credential
 *   tunnel, tunnel/*      the machines' tunnel (README.md); each route checks the node token itself
 *   cross/<machine>/api/… a machine's API for an agent tool (multiMachineDrive), journaled
 *   journal               GET the last cross-machine calls (owner, multiMachineDrive)
 *   che/workspaces        GET, POST a workspace, DELETE ?id= (featureFlags.cheWorkspaces)
 *   che/config            GET, POST the Che configuration (owner)
 */
import { listNodes } from './server/hub.js';
import { tunnelRoutes, addNode, revokeNode, validNodeId, transportFor, crossNodeGranted, setCrossNode } from './server/nodes.js';
import { crossRequest } from './server/cross.js';
import { recordCall, listJournal } from './server/journal.js';
import { createCode, listCodes, cancelCode, enroll } from './server/enroll.js';
import { controller, effectiveConfig } from './server/che/index.js';
import { saveConfig } from './server/che/config.js';

const NO_STORE = { 'Cache-Control': 'no-store' };
const nodeBearer = (request) => /^Bearer\s+hkn_/i.test(request.headers.get('authorization') || '');

export default (ctx) => {
  const { json, fail, readJson } = ctx;
  const drive = () => ctx.hookedSettings()?.featureFlags?.multiMachineDrive === true;
  const cheOn = () => ctx.hookedSettings()?.featureFlags?.cheWorkspaces === true;
  // Managing machines (codes, revocation, grants, the Che configuration) is the owner's, like device
  // tokens: the signed-in user, or with auth off a loopback caller.
  const notOwner = () => fail(403, 'managing machines needs the signed-in owner (or, with auth off, a request from this machine)');
  const driveOff = () => fail(404, 'remote driving is off (Settings → Feature flags → multiMachineDrive)');
  const cheOff = () => fail(404, 'Che workspaces are off (Settings → Extensions → Machines)');
  // What cross.js expects of a SvelteKit event.
  const eventOf = (request, params) => ({ request, url: new URL(request.url), locals: { principal: ctx.principalOf(request) }, params });

  // GET /api/hub/nodes: with multiMachineDrive on, each machine carries its cross-node grant, and a
  // machine holding that grant may list them too (list_machines); another machine is refused.
  function nodesGET(request) {
    const nodes = listNodes();
    if (!drive()) return json({ nodes });
    const p = ctx.principalOf(request);
    if (p?.kind === 'node' || nodeBearer(request)) {
      if (!(p?.kind === 'node' && p.scopes?.includes('cross-node'))) return fail(403, 'node credentials only open the tunnel');
      return json({ nodes });
    }
    return json({ nodes: nodes.map((n) => ({ ...n, crossNode: crossNodeGranted(n.id) })) });
  }

  function nodesDELETE(request) {
    if (!ctx.isOwner(request)) return notOwner();
    const id = new URL(request.url).searchParams.get('id');
    if (!id) return fail(400, 'id required');
    if (!revokeNode(id)) return fail(404, 'no such machine');
    return json({ ok: true });
  }

  const cross = (request, _ctx, params) => {
    if (!drive()) return driveOff();
    const [machine, ...rest] = String(params.path || '').split('/');
    return crossRequest(eventOf(request, { machine, path: rest.join('/') }), { transportFor, record: recordCall, sessionIdForKey: ctx.sessionIdForLaunchKey });
  };

  // tunnel/<reqId> (POST a response), tunnel/<reqId>/body (GET a big request body),
  // tunnel/<reqId>/chunk?seq=n[&end=1] (POST a response in chunks).
  const tunnelSub = {
    GET(request, _ctx, params) {
      const m = /^([^/]+)\/body$/.exec(params.path || '');
      return m ? tunnelRoutes.body(request, m[1]) : fail(404, 'not found');
    },
    POST(request, _ctx, params) {
      const p = params.path || '';
      let m = /^([^/]+)\/chunk$/.exec(p);
      if (m) return tunnelRoutes.chunk(request, m[1], new URL(request.url).searchParams);
      m = /^([^/]+)$/.exec(p);
      return m ? tunnelRoutes.response(request, m[1]) : fail(404, 'not found');
    },
  };

  return {
    nodes: { GET: nodesGET, DELETE: nodesDELETE },
    'nodes/cross-node': {
      async POST(request) {
        if (!drive()) return driveOff();
        if (!ctx.isOwner(request)) return notOwner();
        const body = (await readJson(request)) || {};
        if (typeof body.id !== 'string' || !body.id) return fail(400, 'id required');
        if (typeof body.on !== 'boolean') return fail(400, 'on must be true or false');
        const r = setCrossNode(body.id, body.on);
        if (!r) return fail(404, 'no such tunnel machine');
        return json({ ok: true, ...r });
      },
    },
    'enroll-codes': {
      GET(request) {
        if (!ctx.isOwner(request)) return notOwner();
        return json({ ok: true, codes: listCodes() }, { headers: NO_STORE });
      },
      async POST(request) {
        if (!ctx.isOwner(request)) return notOwner();
        const body = (await readJson(request)) || {};
        try {
          const c = createCode({ label: body.label });
          return json({ ok: true, id: c.id, code: c.code, label: c.label, expiresAt: c.expiresAt, hubUrl: ctx.publicOrigin(request) }, { headers: NO_STORE });
        } catch (e) {
          return fail(429, e.message || String(e));
        }
      },
      DELETE(request) {
        if (!ctx.isOwner(request)) return notOwner();
        const id = new URL(request.url).searchParams.get('id');
        if (!id) return fail(400, 'id required');
        if (!cancelCode(id)) return fail(404, 'no such code');
        return json({ ok: true });
      },
    },
    // Public (exempt from the guard in server/auth.js). 400 bad body or id, 401 unknown / expired /
    // used code, 409 node id taken (the code stays usable), 429 too many failures.
    enroll: {
      async POST(request) {
        const body = await readJson(request);
        const r = enroll(body, { ip: ctx.requestRateKey(request), addNode, idOk: validNodeId });
        return json(r.body, { status: r.status, headers: { ...NO_STORE, ...(r.headers || {}) } });
      },
    },
    // The tunnel. Every route authenticates the node itself (bearer token + X-Hooked-Node).
    tunnel: { GET: (request) => tunnelRoutes.tunnel(request) },
    'tunnel/probe': { POST: (request) => tunnelRoutes.probe(request) },
    'tunnel/leave': { POST: (request) => tunnelRoutes.leave(request) },
    'tunnel/*': tunnelSub,
    'cross/*': { GET: cross, POST: cross, PUT: cross, PATCH: cross, DELETE: cross },
    journal: {
      GET(request) {
        if (!drive()) return driveOff();
        if (!ctx.isOwner(request)) return notOwner();
        return json({ ok: true, entries: listJournal(new URL(request.url).searchParams.get('limit')) }, { headers: NO_STORE });
      },
    },
    // Che workspaces. Creating and removing one is a write (a drive token or the owner, the guard's
    // rule); the configuration is the owner's.
    'che/workspaces': {
      GET() {
        if (!cheOn()) return cheOff();
        const { problem, ...cfg } = effectiveConfig();
        return json({ ok: true, workspaces: controller().list(), config: { ...cfg, problem } }, { headers: NO_STORE });
      },
      async POST(request) {
        if (!cheOn()) return cheOff();
        const r = await controller().create(await readJson(request));
        if (r.error) return fail(r.status || 400, r.error);
        return json({ ok: true, workspace: r.workspace });
      },
      async DELETE(request) {
        if (!cheOn()) return cheOff();
        const id = new URL(request.url).searchParams.get('id');
        if (!id) return fail(400, 'id required');
        if (!(await controller().remove(id))) return fail(404, 'no such workspace');
        return json({ ok: true });
      },
    },
    'che/config': {
      GET(request) {
        if (!cheOn()) return cheOff();
        if (!ctx.isOwner(request)) return fail(403, 'the Che configuration is the owner\'s');
        return json({ ok: true, config: effectiveConfig() }, { headers: NO_STORE });
      },
      async POST(request) {
        if (!cheOn()) return cheOff();
        if (!ctx.isOwner(request)) return fail(403, 'the Che configuration is the owner\'s');
        const r = saveConfig((await readJson(request)) || {});
        if (r.error) return fail(400, r.error);
        controller().tick().catch(() => {});
        return json({ ok: true, config: effectiveConfig() });
      },
    },
  };
};
