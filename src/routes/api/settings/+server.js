import { json } from '@sveltejs/kit';
import { readSettings, writeSettings, applyGitSyncSetting, applyExtensionSettings, emitExtensionEvent } from '#lib/server/core.js';
import { fail, readJson } from '#lib/server/respond.js';

// Réglages persistants de hooked (settings.json côté serveur). GET renvoie l'objet complet
// (défauts inclus, the keys of the extensions that are on) ; POST fusionne un patch partiel,
// valide, persiste et renvoie le résultat.
// GET is a plain read: the settings-driven background loops start with the server
// (src/hooks.server.js) and are re-applied by POST when a setting changes.
export function GET() {
  return json(readSettings());
}

export async function POST({ request }) {
  const body = await readJson(request);
  if (!body || typeof body !== 'object') return fail(400, 'invalid request');
  try {
    const settings = writeSettings(body);
    applyGitSyncSetting(settings); // (dé)marre la boucle immédiatement au toggle de autoGitSync
    applyExtensionSettings(settings); // an extension switched on / off starts / stops its loops now (PR review tags too)
    emitExtensionEvent('settings:changed', { keys: Object.keys(body) });
    // Keys nobody owns now (an extension that is off): not written, kept on disk as they were.
    const ignored = Object.keys(body).filter((k) => !(k in settings));
    return json({ ok: true, settings, ...(ignored.length ? { ignored } : {}) });
  } catch (e) {
    return fail(500, e.message || String(e));
  }
}
