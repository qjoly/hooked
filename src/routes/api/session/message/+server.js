import { json } from '@sveltejs/kit';
import { findSessionAny, engineForSession } from '#lib/server/core.js';
import { fail } from '#lib/server/respond.js';

// Texte COMPLET d'un message user, chargé à la demande quand la bulle a été marqué `truncated`
// (« Show more » dans le fil). `uuid` est le point de coupe déjà exposé par la conversation
// (forkUuid) : on ne sert donc jamais qu'une ligne du store de CETTE session (Claude : son
// transcript, ou celui d'un de ses sous-agents quand `agent` est fourni ; pi : l'entrée du fichier
// de session ; journal : l'enregistrement).
export function GET({ url }) {
  const id = url.searchParams.get('id');
  const uuid = url.searchParams.get('uuid');
  const agent = url.searchParams.get('agent');
  if (!id || !uuid) return fail(400, 'id and uuid required');
  const s = findSessionAny(id);
  if (!s || !s.file) return fail(404, 'session not found');
  const eng = engineForSession(s);
  const text = eng && typeof eng.messageText === 'function' ? eng.messageText(s, uuid, agent || null) : null;
  if (text == null) return fail(404, 'message not found');
  return json({ text });
}
