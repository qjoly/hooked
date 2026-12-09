// Icon and tint of a subagent's status (server/subagents.js → subagentStatus), shared by the dock
// summary and the Agents card. A detail from an older server has no status: no icon then.
export const AGENT_STATUS = {
  running: { icon: 'working',      tint: 'working',   label: 'running' },
  done:    { icon: 'circle-check', tint: 'ended',     label: 'done' },
  failed:  { icon: 'attention',    tint: 'attention', label: 'failed' },
  stopped: { icon: 'ban',          tint: 'waiting',   label: 'stopped' },
};

// What a running agent is doing, on one line: its last tool call, else its last sentence.
export function agentActivity(a) {
  const p = a && a.progress;
  if (!p) return '';
  if (p.lastTool) return p.lastTool.detail ? `${p.lastTool.name} · ${p.lastTool.detail}` : p.lastTool.name;
  return p.lastText || '';
}

// Running agents first, then the order they were launched in.
export function sortAgents(list) {
  return list
    .map((a, i) => ({ a, i }))
    .sort((x, y) => (y.a.status === 'running') - (x.a.status === 'running') || x.i - y.i)
    .map((x) => x.a);
}
