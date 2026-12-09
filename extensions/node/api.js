/*
 * /api/node/* (docs/extensions.md: `api.js` → /api/node/<rest>). 404 `extension_off` while the node
 * extension is off.
 *
 *   info          GET { id, label, version, role, hub: { url, status, lastContact } | null }
 *   upstream/*    this machine's agent tools reaching the fleet through its hub (server/upstream.js),
 *                 while multiMachineDrive is on here
 */
import { nodeInfo } from './server/info.js';
import { hubState, configuredNodeId } from './server/index.js';
import { loadHubConfig } from './server/config.js';
import { upstreamRequest } from './server/upstream.js';

// The hub this node is connected to, with its token: null while the extension is idle (no
// hub.json, mode off/direct, or not started). Read at each call, like the tunnel re-reads hub.json.
function upstreamConfig() {
  if (!configuredNodeId()) return null;
  const r = loadHubConfig();
  return r.config ? { hubUrl: r.config.hubUrl, token: r.config.token, nodeId: r.config.nodeId } : null;
}

export default (ctx) => {
  const upstream = (request, _ctx, params) => {
    if (ctx.hookedSettings()?.featureFlags?.multiMachineDrive !== true) return ctx.fail(404, 'remote driving is off (Settings → Feature flags → multiMachineDrive)');
    const event = { request, url: new URL(request.url), locals: { principal: ctx.principalOf(request) }, params: { path: params.path } };
    return upstreamRequest(event, { config: upstreamConfig, sessionIdForKey: ctx.sessionIdForLaunchKey });
  };
  return {
    info: { GET: () => ctx.json(nodeInfo(hubState(), configuredNodeId())) },
    'upstream/*': { GET: upstream, POST: upstream, PUT: upstream, PATCH: upstream, DELETE: upstream },
  };
};
