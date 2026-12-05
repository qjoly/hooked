import { json } from '@sveltejs/kit';
import { findSessionAny, engineForSession, capabilitiesOf } from '#lib/server/core.js';

// déroulé interne complet d'un sous-agent (sa propre conversation : tools, reads, edits…), par
// l'engine de la session (`subagentDetail`, capacité `subagents`). Sans → 404.
export async function GET({ url }) {
  const q = url.searchParams;
  const sid = q.get('session');
  const parent = findSessionAny(sid);
  if (parent && !capabilitiesOf(parent.provider).subagents) return json({}, { status: 404 });
  const eng = engineForSession(parent);
  const detail = eng && typeof eng.subagentDetail === 'function' ? eng.subagentDetail(parent || { id: sid }, q.get('agent')) : null;
  if (!detail) return json({}, { status: 404 });
  return json(detail);
}
