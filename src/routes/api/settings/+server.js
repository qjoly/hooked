import { json } from '@sveltejs/kit';
import { readSettings, writeSettings, applyGitSyncSetting, applyExtensionSettings, emitExtensionEvent } from '#lib/server/core.js';
import { fail, readJson } from '#lib/server/respond.js';
import { hasPassword, listDeviceTokens, accessControlOn, authMode, canChangeAuth } from '#server/auth.js';

// Réglages persistants de hooked (settings.json côté serveur). GET renvoie l'objet complet
// (défauts inclus, the keys of the extensions that are on) ; POST fusionne un patch partiel,
// valide, persiste et renvoie le résultat.
// GET is a plain read: the settings-driven background loops start with the server
// (src/hooks.server.js) and are re-applied by POST when a setting changes.
export function GET() {
  return json(readSettings());
}

export async function POST(event) {
  const body = await readJson(event.request);
  if (!body || typeof body !== 'object') return fail(400, 'invalid request');
  // Never let a switch lock the owner out (server/auth.js): 'login' needs a password to sign in
  // with, 'tokens' at least one device token to call the API with.
  if (body.auth !== undefined && body.auth !== readSettings().auth) {
    // Only the owner changes who may get in (server/auth.js canChangeAuth): a drive token or an
    // agent's internal token must not be able to switch authentication off.
    if (!canChangeAuth({ mode: authMode(), principal: event.locals?.principal, event })) {
      return fail(403, 'only the owner can change authentication (sign in, or use a device token on this machine)');
    }
    // Authentication is behind the accessControl flag: turning it on needs the flag (in this same
    // patch or already set). Turning it back off is always allowed.
    const current = readSettings();
    const flagged = { ...current, featureFlags: body.featureFlags ?? current.featureFlags, auth: 'off' };
    if (body.auth !== 'off' && !accessControlOn(flagged)) return fail(400, 'turn on the accessControl feature flag first (Settings → Feature flags)');
    if (body.auth === 'login' && !hasPassword()) return fail(400, 'set a password before switching to login');
    if (body.auth === 'tokens' && !listDeviceTokens().length) return fail(400, 'create a device token before switching to tokens');
  }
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
