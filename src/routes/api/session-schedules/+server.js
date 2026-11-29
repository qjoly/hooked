// Scheduled tasks inside sessions (server/sessionSchedules.js). GET ?session= lists one session's
// tasks (all without it). POST { op: 'add', session | launchKey, when, prompt, times? }, { op: 'list' }
// or { op: 'pause' | 'resume' | 'cancel' | 'run', id }. Off with the `sessionSchedules` feature flag.
import { json } from '@sveltejs/kit';
import { schedulesOn, listSchedules, addSchedule, updateSchedule, sessionForLaunchKey } from '#lib/server/core.js';
import { ok, fail, readJson } from '#lib/server/respond.js';

const OFF = 'scheduled tasks in sessions are off (Settings → Feature flags)';

export function GET({ url }) {
  if (!schedulesOn()) return fail(404, OFF);
  return json({ tasks: listSchedules({ session: url.searchParams.get('session') || undefined }) });
}

export async function POST({ request }) {
  if (!schedulesOn()) return fail(404, OFF);
  const b = await readJson(request);
  if (!b || typeof b !== 'object') return fail(400, 'invalid request');
  try {
    // An agent names its own session through its launch key (MCP tools), never by id.
    const session = b.launchKey ? sessionForLaunchKey(b.launchKey) : b.session;
    if (b.launchKey && !session) return fail(400, 'this session is not driven by hooked');
    if (b.op === 'add') {
      return ok({ task: addSchedule({ session, when: b.when, prompt: b.prompt, times: b.times ?? null, createdBy: b.launchKey ? 'agent' : 'user' }) });
    }
    if (b.op === 'list') return ok({ tasks: listSchedules({ session }) });
    if (b.launchKey && !listSchedules({ session }).some((t) => t.id === b.id)) return fail(400, 'no such task in this session');
    return ok({ task: updateSchedule(b.id, b.op) });
  } catch (e) {
    return fail(e.code === 400 ? 400 : 500, e.message || String(e));
  }
}
