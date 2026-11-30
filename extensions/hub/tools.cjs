/*
 * The hub extension's agent tools: the machine tools (lib/machineTools.cjs) over this hub's routes,
 * while multiMachineDrive is on, and the Che tools (lib/cheTools.cjs) while
 * `featureFlags.cheWorkspaces` is on. Both read from settings.json when the MCP server or the pi
 * package loads: a switch applies to sessions launched afterwards.
 *
 * None while the hub extension's own switch is off: the registry reads every bundled extension's
 * tool names when it loads them, on or off, and refuses a name two extensions declare. A node (hub
 * off, node on) would otherwise lose its own machine tools to the hub's.
 */
'use strict';

const { machineTools, driveFlagOn, readHookedSettings } = require('./lib/machineTools.cjs');
const { cheTools } = require('./lib/cheTools.cjs');

const HUB_BASE = '/api/hub';

module.exports = (h) => {
  const settings = readHookedSettings();
  if (settings.extensions?.hub !== true) return { tools: [] };
  const che = settings.featureFlags?.cheWorkspaces === true;
  return { tools: [
    ...(driveFlagOn() ? machineTools(HUB_BASE, { request: h.httpRequest }) : []),
    ...(che ? cheTools(h) : []),
  ] };
};
