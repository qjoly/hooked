import { buildSessionsWarm, configuredProviders, providerList, mergeRemoteSessions } from '#lib/server/core.js';
import { jsonWithEtag } from '#lib/server/respond.js';

export async function GET({ request }) {
  // Other machines' sessions (server/sessionSources.js) follow the local ones; with no source
  // registered this is the local list itself, so the payload and its ETag are unchanged.
  const sessions = mergeRemoteSessions(await buildSessionsWarm());
  // `now` changes on every call: keep it out of the validator so an idle dashboard gets 304s.
  // `providers` / `providerList` too: they only change with the settings or an installed CLI (the
  // settings page refetches /api/providers after a change).
  return jsonWithEtag(request, {
    sessions,
    now: new Date().toISOString(),
    providers: configuredProviders(),
    providerList: providerList(),
  }, sessions);
}
