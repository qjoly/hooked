import { json } from '@sveltejs/kit';
import {
  answerPrApproval, listPrApprovals, prDecisionText, readSettings, requestPrApproval, sessionIdForLaunchKey,
} from '#lib/server/core.js';

// Pending pull request approvals, oldest first (the desktop app reads them when it starts).
export function GET() {
  return json({ approvals: listPrApprovals() });
}

// op "request": from the hooked MCP tool request_pr_approval, keyed by the caller's launch key.
//   The response waits for the user's decision: { decision, title, body, note, text }.
// op "answer": from the web card or the desktop window: { id, decision, title?, body?, note? }.
export async function POST({ request }) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: 'invalid request' }, { status: 400 });
  if (body.op === 'answer') {
    const r = answerPrApproval(body.id, body);
    return r.error ? json({ error: r.error }, { status: r.code }) : json({ ok: true });
  }
  if (body.op !== 'request') return json({ error: 'unknown op' }, { status: 400 });
  if (!readSettings().prGate) return json({ error: 'the PR approval gate is off in hooked settings' }, { status: 403 });
  const session = sessionIdForLaunchKey(body.launchKey) || null;
  const r = await requestPrApproval({ sessionId: session, input: body.input, signal: request.signal });
  return json({ ...r, text: prDecisionText(r) });
}
