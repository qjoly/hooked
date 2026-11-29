/*
 * /api/node/* (src/routes/api/node/…/+server.js re-export these). 404 while the module or the
 * multiMachine feature flag is off (gated reads the manifest's `flag`).
 */
import { json } from '@sveltejs/kit';
import { gated } from '#lib/server/modules.js';
import { nodeInfo } from './server/info.js';
import { hubState, configuredNodeId } from './server/index.js';

// GET /api/node/info: { id, label, version, role, hub: { url, status, lastContact } | null }.
export const GET = gated('node', () => json(nodeInfo(hubState(), configuredNodeId())));
