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
 *   view                  the Machines page as a declarative view for the app (lib/view.js):
 *                         GET ?path=, POST { op, id, form } from its buttons
 */
import { listNodes } from './server/hub.js';
import { tunnelRoutes, addNode, revokeNode, validNodeId, transportFor, crossNodeGranted, setCrossNode, setHidden } from './server/nodes.js';
import { crossRequest } from './server/cross.js';
import { recordCall, listJournal } from './server/journal.js';
import { createCode, listCodes, cancelCode, enroll } from './server/enroll.js';
import { controller, effectiveConfig } from './server/che/index.js';
import { saveConfig } from './server/che/config.js';
import { machinesView, addView, journalView, workspacesView, newWorkspaceView, cheConfigView, CHE_NUMBER_KEYS } from './lib/view.js';

const NO_STORE = { 'Cache-Control': 'no-store' };
// Codes the owner just created, kept so the page can show them until closed (the registry only keeps
// their hash): the browser used to hold them, the app's view is rebuilt from the server on every
// refresh. Dropped once closed, cancelled, used or expired; never shown to anyone but the owner.
const FRESH = (globalThis[Symbol.for('hooked.hub.freshCodes')] ??= new Map());
// The aggregator's per-machine session counts (server/index.js pins it there).
const sessionCounts = () => {
  const snap = globalThis[Symbol.for('hooked.hub.lifecycle')]?.aggregator?.snapshot?.() || {};
  return Object.fromEntries(Object.entries(snap).map(([id, e]) => [id, e.count || 0]));
};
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

  // ─── the declarative view (lib/view.js) ───────────────────────────────────────────────────
  function freshCodes() {
    const pending = new Set(listCodes().map((c) => c.id));
    for (const [id, f] of FRESH) if (!pending.has(id) || Date.parse(f.expiresAt) <= Date.now()) FRESH.delete(id);
    return [...FRESH.values()];
  }

  function view(request, path) {
    const owner = ctx.isOwner(request);
    const [page, sub] = String(path || '').split('/');
    if (page === 'workspaces' && cheOn()) {
      const { problem, ...cfg } = effectiveConfig();
      const config = { ...cfg, problem };
      if (sub === 'new' && !problem) return newWorkspaceView(config);
      if (sub === 'config' && owner) return cheConfigView(effectiveConfig());
      return workspacesView({ workspaces: controller().list(), config, canConfigure: owner });
    }
    if (page === 'add' && owner) return addView();
    if (page === 'journal' && owner && drive()) return journalView(listJournal(100));
    const nodes = listNodes();
    return machinesView({
      nodes: drive() ? nodes.map((n) => ({ ...n, crossNode: crossNodeGranted(n.id) })) : nodes,
      counts: sessionCounts(),
      owner,
      codes: owner ? listCodes() : [],
      fresh: owner ? freshCodes() : [],
      drive: drive(),
      che: cheOn(),
      journalCount: owner && drive() ? listJournal(100).length : null,
    });
  }

  async function viewAction(request, { op, id, on, form } = {}) {
    const owner = ctx.isOwner(request);
    const ownerOnly = ['create-code', 'cancel-code', 'dismiss', 'revoke', 'cross-node', 'hide', 'che-config'];
    if (ownerOnly.includes(op) && !owner) return { error: 'Managing machines needs the signed-in owner (or, with auth off, a request from this machine)' };
    const f = form || {};
    switch (op) {
      case 'create-code': {
        try {
          const c = createCode({ label: f.label });
          FRESH.set(c.id, { id: c.id, code: c.code, label: c.label, expiresAt: c.expiresAt, hubUrl: ctx.publicOrigin(request) });
          return { view: '' };
        } catch (e) {
          return { error: e.message || String(e) };
        }
      }
      case 'dismiss': FRESH.delete(id); return { view: '' };
      case 'cancel-code': FRESH.delete(id); cancelCode(id); return { flash: 'Code cancelled' };
      case 'revoke': return revokeNode(id) ? { flash: 'Machine revoked' } : { error: 'no such machine' };
      case 'cross-node': {
        if (!drive()) return { error: 'remote driving is off (Settings → Feature flags → multiMachineDrive)' };
        return setCrossNode(id, on === true) ? { flash: on ? 'Cross-node granted' : 'Cross-node withdrawn' } : { error: 'no such tunnel machine' };
      }
      case 'hide': return setHidden(id, on === true) ? { flash: on ? 'Sessions hidden' : 'Sessions shown' } : { error: 'no such machine' };
      case 'ws-create': {
        if (!cheOn()) return { error: 'Che workspaces are off' };
        const errors = {};
        if (!String(f.repo || '').trim()) errors.repo = 'A repository is needed';
        if (!String(f.prompt || '').trim()) errors.prompt = 'A prompt is needed';
        if (Object.keys(errors).length) return { errors };
        const r = await controller().create({ repo: f.repo, branch: f.branch, devfile: f.devfile, prompt: f.prompt, mode: f.mode || undefined });
        return r.error ? { error: r.error } : { flash: 'Workspace created', view: 'workspaces' };
      }
      case 'ws-delete': {
        if (!cheOn()) return { error: 'Che workspaces are off' };
        return (await controller().remove(id)) ? { flash: 'Workspace deleted' } : { error: 'no such workspace' };
      }
      case 'che-config': {
        if (!cheOn()) return { error: 'Che workspaces are off' };
        const pinned = new Set(effectiveConfig().pinned || []);
        const patch = {};
        for (const [k, v] of Object.entries(f)) {
          if (pinned.has(k)) continue;
          const t = typeof v === 'string' ? v.trim() : v;
          patch[k] = CHE_NUMBER_KEYS.includes(k) && t !== '' && t != null ? Number(t) : t;
        }
        const r = saveConfig(patch);
        if (r.error) return { error: r.error };
        controller().tick().catch(() => {});
        return { flash: 'Saved', view: 'workspaces' };
      }
      default: return { error: `unknown action ${op}` };
    }
  }

  return {
    view: {
      GET: (request) => json(view(request, new URL(request.url).searchParams.get('path')), { headers: NO_STORE }),
      async POST(request) {
        return json(await viewAction(request, (await readJson(request)) || {}), { headers: NO_STORE });
      },
    },
    nodes: { GET: nodesGET, DELETE: nodesDELETE },
    'nodes/hidden': {
      async POST(request) {
        if (!ctx.isOwner(request)) return notOwner();
        const body = (await readJson(request)) || {};
        if (typeof body.id !== 'string' || !body.id) return fail(400, 'id required');
        if (typeof body.on !== 'boolean') return fail(400, 'on must be true or false');
        const r = setHidden(body.id, body.on);
        if (!r) return fail(404, 'no such machine');
        return json({ ok: true, ...r });
      },
    },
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
