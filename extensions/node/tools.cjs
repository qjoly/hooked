/*
 * The node extension's agent tools: the machine tools (lib/machineTools.cjs, list_machines,
 * machine_*), reaching the fleet through this node's hub. They call this hooked's
 * /api/node/upstream/… (server/upstream.js), which forwards to the hub with the node's token: the
 * token never enters a session's environment. The hub only lets them through once its owner granted
 * this machine "cross-node" (Machines page).
 *
 * Served only while multiMachineDrive is on here. When this hooked is also a hub (the hub
 * extension switched on in its settings), the hub's tools of the same names take over and these
 * yield: no tool is declared twice.
 */
'use strict';

const { machineTools, driveFlagOn, readHookedSettings } = require('./lib/machineTools.cjs');

const UPSTREAM_BASE = '/api/node/upstream';

// Declared only while this extension is on and the hub's is not (the registry reads every bundled
// extension's tool names, on or off, and refuses a name declared twice: see the hub's tools.cjs).
function served(settings = readHookedSettings()) {
  return settings.extensions?.node === true && settings.extensions?.hub !== true;
}

module.exports = (h) => ({
  tools: served() && driveFlagOn() ? machineTools(UPSTREAM_BASE, { request: h.httpRequest }) : [],
});
module.exports.UPSTREAM_BASE = UPSTREAM_BASE;
