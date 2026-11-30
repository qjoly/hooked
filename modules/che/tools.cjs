/*
 * The Che module's agent tools (cf. modules/index.js): start a session in a fresh Eclipse Che
 * workspace, follow and delete workspaces. The MCP server (mcp/server.cjs) serves them to Claude
 * and ACP sessions, the module's pi package (./pi) to pi sessions; both only while the module is on
 * (which needs the cheWorkspaces feature flag).
 *
 * Once a workspace is running it is a machine of the fleet (`che-<id>`): the hub module's
 * machine_get_session / machine_reply follow and drive its session (multiMachineDrive).
 */
'use strict';

const { httpRequest } = require('../../mcp/http.cjs');

const tools = [
  {
    name: 'che_start_session',
    description:
      'Starts a session in a fresh Eclipse Che workspace: clones `repo` (at `branch`), starts hooked there, attaches it to this hub ' +
      'as a machine named che-<id>, and launches `prompt` as its first message. Takes a few minutes; poll che_list_workspaces until ' +
      'phase is "running", then follow the session with machine_get_session (machine = nodeId, session = sessionId). ' +
      'The workspace stops (or is deleted) on its own after a period without activity.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'git URL to clone (https://… or git@host:path), without credentials' },
        branch: { type: 'string', description: 'branch, tag or commit to check out (default: the default branch)' },
        devfile: { type: 'string', description: 'optional https URL of a devfile used as the workspace parent (tools, extra containers)' },
        prompt: { type: 'string', description: 'first message of the session' },
        model: { type: 'string', description: 'optional model' },
        provider: { type: 'string', description: 'optional agent provider id (claude, pi…) of the workspace' },
        mode: { type: 'string', enum: ['default', 'acceptEdits', 'auto', 'plan', 'dontAsk'], description: 'optional permission mode' },
        label: { type: 'string', description: 'optional name shown on the Workspaces and Machines pages' },
      },
      required: ['repo', 'prompt'],
      additionalProperties: false,
    },
    run: (a) => httpRequest('POST', '/api/che/workspaces', a),
  },
  {
    name: 'che_list_workspaces',
    description: 'Lists the Che workspaces this hub manages: phase (starting, launching, running, stopped, failed), machine (nodeId) and its status, session id, repository and last activity.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => {
      const r = await httpRequest('GET', '/api/che/workspaces');
      if (!r.ok || !r.data) return r;
      return { ok: true, data: { workspaces: r.data.workspaces || [], problem: (r.data.config && r.data.config.problem) || null } };
    },
  },
  {
    name: 'che_delete_workspace',
    description: 'Deletes a Che workspace (its DevWorkspace, its volume and its session) and revokes its machine. Irreversible.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'workspace id (see che_list_workspaces)' } },
      required: ['id'],
      additionalProperties: false,
    },
    // A JSON body, even empty: SvelteKit refuses a body-less DELETE without Origin as a cross-site form.
    run: (a) => httpRequest('DELETE', '/api/che/workspaces?id=' + encodeURIComponent(a.id), { id: a.id }),
  },
];

module.exports = { tools };
