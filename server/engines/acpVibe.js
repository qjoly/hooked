// Mistral Vibe's extensions to ACP (vibe/acp: tool-call `_meta`, `_session/*` ext methods), read
// in one place. Every reader returns null, and every call resolves false, for other agents.

const metaOf = (tool) => (tool && tool.meta && typeof tool.meta === 'object' ? tool.meta : null);

// A sub-agent call: { agent, task, childSessionId, turns, response }, or null.
function vibeSubagent(tool) {
  const m = metaOf(tool);
  if (!m || (m.effect_kind !== 'subagent' && !m.child_session_id)) return null;
  return {
    agent: typeof m.agent === 'string' ? m.agent : null,
    task: typeof m.task === 'string' ? m.task : null,
    childSessionId: typeof m.child_session_id === 'string' ? m.child_session_id : null,
    turns: Number.isFinite(m.turn_count) ? m.turn_count : null,
    response: typeof m.response === 'string' ? m.response : null,
  };
}

// A background-process call (`process.start|stop|output|list|write`): { action, processId,
// command, status, exitCode }, or null.
function vibeProcess(tool) {
  const m = metaOf(tool);
  if (!m || m.effect_kind !== 'process') return null;
  const name = String(m.tool_name || tool.name || '');
  const action = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : name;
  const input = tool.input && typeof tool.input === 'object' ? tool.input : {};
  let out = tool.rawOutput && typeof tool.rawOutput === 'object' ? tool.rawOutput : null;
  if (!out && typeof tool.output === 'string' && tool.output.trim().startsWith('{')) {
    try { out = JSON.parse(tool.output); } catch (_) { out = null; }
  }
  const o = out || {};
  return {
    action,
    processId: o.processId || o.process_id || input.processId || input.process_id || null,
    command: typeof input.command === 'string' ? input.command : null,
    status: typeof o.status === 'string' ? o.status : null,
    exitCode: Number.isFinite(o.exitCode) ? o.exitCode : (Number.isFinite(o.exit_code) ? o.exit_code : null),
  };
}

// Deletes a session from Vibe's store (`_session/delete`, also closes it when live).
async function vibeDeleteSession(client, sessionId) {
  try { await client.call('_session/delete', { sessionId }, 15_000); return true; } catch (_) { return false; }
}

export { vibeSubagent, vibeProcess, vibeDeleteSession };
