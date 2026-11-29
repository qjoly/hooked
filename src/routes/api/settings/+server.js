import { json } from '@sveltejs/kit';
import { readSettings, writeSettings, applyGitSyncSetting, applyRemoteControlSetting, applyAutoTagSetting, applyWarmupSetting, applyModuleSettings } from '#lib/server/core.js';
import { fail, readJson } from '#lib/server/respond.js';
import { hasPassword, listDeviceTokens, accessControlOn, authMode, canChangeAuth } from '#server/auth.js';

// Réglages persistants de hooked (settings.json côté serveur). GET renvoie l'objet complet
// (défauts inclus) ; POST fusionne un patch partiel, valide, persiste et renvoie le résultat.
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
    applyAutoTagSetting(settings);
    applyRemoteControlSetting(settings); // réconcilie les démons remote-control au changement de liste
    applyWarmupSetting(settings); // le tick relit la config, donc activer la fenêtre 5 h prend effet tout de suite
    applyModuleSettings(settings); // a module switched on / off starts / stops its loops now (PR review tags too)
    return json({ ok: true, settings });
  } catch (e) {
    return fail(500, e.message || String(e));
  }
}
