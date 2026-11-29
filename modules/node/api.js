/*
 * /api/node/* (src/routes/api/node/…/+server.js re-export these). 404 while the module or the
 * multiMachine feature flag is off (gated reads the manifest's `flag`).
 */
import { json } from '@sveltejs/kit';
import { gated, gatedFlag } from '#lib/server/modules.js';
import { sessionIdForLaunchKey } from '#server/agent.js';
import { nodeInfo } from './server/info.js';
import { hubState, configuredNodeId } from './server/index.js';
import { loadHubConfig } from './server/config.js';
import { upstreamRequest } from './server/upstream.js';

// GET /api/node/info: { id, label, version, role, hub: { url, status, lastContact } | null }.
export const GET = gated('node', () => json(nodeInfo(hubState(), configuredNodeId())));

// The hub this node is connected to, with its token: null while the module is idle (no hub.json,
// mode off/direct, or not started). Read at each call, like the tunnel re-reads hub.json.
function upstreamConfig() {
  if (!configuredNodeId()) return null;
  const r = loadHubConfig();
  return r.config ? { hubUrl: r.config.hubUrl, token: r.config.token, nodeId: r.config.nodeId } : null;
}

// /api/node/upstream/<path>: this node's agent tools reaching the fleet through the hub
// (server/upstream.js). Only while multiMachineDrive is on here.
const upstream = gatedFlag('node', 'multiMachineDrive', (event) => upstreamRequest(event, { config: upstreamConfig, sessionIdForKey: sessionIdForLaunchKey }));
export { upstream as upstreamGET, upstream as upstreamHEAD, upstream as upstreamPOST, upstream as upstreamPUT, upstream as upstreamPATCH, upstream as upstreamDELETE };
