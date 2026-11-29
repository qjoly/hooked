/*
 * The node module's agent tools: the hub module's machine tools (list_machines, machine_*; built by
 * modules/hub/tools.cjs `machineTools`), reaching the fleet through this node's hub. They call this
 * hooked's /api/node/upstream/… (server/upstream.js), which forwards to the hub with the node's
 * token: the token never enters a session's environment. The hub only lets them through once its
 * owner granted this machine "cross-node" (Machines page).
 *
 * Served only while multiMachineDrive is on here. When this instance is also the hub (the hub
 * module is on, or HOOKED_MODULES is not given: a server registered by hand serves every module),
 * the hub module's tools of the same names take over and these yield: no tool is declared twice.
 */
'use strict';

const UPSTREAM_BASE = '/api/node/upstream';

// Does the hub module serve the machine tools in this process? HOOKED_MODULES lists the modules on
// (hooked passes it to the MCP server and to pi); without it every module's tools are loaded.
function hubServesTools(env = process.env) {
  if (env.HOOKED_MODULES == null) return true;
  return String(env.HOOKED_MODULES).split(',').map((x) => x.trim()).includes('hub');
}

let hub = null;
try { hub = require('../hub/tools.cjs'); } catch (_) { /* no hub module in this checkout: no tools */ }

function nodeTools({ env = process.env, driveOn = hub ? hub.driveFlagOn : () => false, ...opts } = {}) {
  if (!hub || hubServesTools(env) || !driveOn({ env })) return [];
  return hub.machineTools(UPSTREAM_BASE, { env, ...opts });
}

module.exports = { tools: nodeTools(), nodeTools, hubServesTools, UPSTREAM_BASE };
