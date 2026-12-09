import { promisify } from 'node:util';
import { gzip as gzipCb } from 'node:zlib';
import { dev } from '$app/env';
import { readSettings, resumeDrivenSessions, startDrivenSnapshot, installShutdownHook, startAutoCompactScheduler, applyGitSyncSetting, loadExternalEngines, bootExtensions, extensionsAfterResume, setExtensionsNotifier, startSessionSchedules, webAppResponse } from '#lib/server/core.js';
import { broadcastEvent } from '#lib/server/live.js';
import { authMode, authenticate, rememberRequest, guardPath, routedPath, guardDecision, exposureWarning, accessControlOn, isAccessControlPath } from '#server/auth.js';
import { hasSessionSources, ownerOf, sourceRequest, listSessionSources, localIdsKnown, mergeRemoteSessions, onSourceTick } from '#server/sessionSources.js';
import { buildSessionsWarm } from '#server/stats.js';
import { routeRemoteRequest, mergedMapKey, withMergedMap, invalidateMachineMaps } from '#server/remoteRoute.js';
import { flagOn } from '#lib/featureFlags.js';
import { readTags, readSessionMeta } from '#lib/server/core.js';

const gzip = promisify(gzipCb);

// Ctrl+C has to actually stop the process. adapter-node closes the HTTP listener on SIGINT but
// never exits, so any handle left behind (fs watchers, driven subprocesses, PTYs) keeps hooked
// alive with a dead dashboard. Installed in dev too: the handles are the same there.
installShutdownHook();

// External provider engines (modules in HOOKED_PROVIDERS_DIR, default ~/.claude/hooked/providers):
// loaded in every deployment so their providers show up; driven sessions are resumed after it.
const enginesReady = loadExternalEngines().catch(() => {});

// Server-init side effects. Skipped for an AD HOC `npm run live`/`npm run dev` (a developer
// hacking on hooked itself) — we don't want that boot spawning claude processes against the live
// environment: the daily-digest scheduler (a model call), the remote-control daemons, or resuming
// driven sessions. But NOT skipped for the actual installed service running in dev mode
// (`service-install --dev` — e.g. a stopgap while the prod build is broken on some machine): that
// IS the real, persistent hooked instance, and its driven sessions still need to survive a restart
// same as prod's. `HOOKED_MODE` is only ever set by deploy/service-run.sh (baked into the launchd
// plist/systemd unit at `service-install` time, prod or dev) — its presence is exactly the signal
// that this is the service, not a bare terminal `npm run live`.
// Extensions (extensions/*, ~/.claude/hooked/extensions/*) load at runtime. Those that launch
// sessions (the Cron scheduler, the Flows engine) only run in the service, by the same rule as the
// block below; PR watches (GitHub) run everywhere, since they only wake the sessions of this
// process. In `npm run live` an edit in an extension folder reloads it.
// The desktop app reads only the data lines of the stream: the payload names the event too.
setExtensionsNotifier(() => broadcastEvent('extensionsChanged', { extensionsChanged: true }));
const extensionsReady = bootExtensions({ service: !dev || !!process.env.HOOKED_MODE, watch: dev }).catch((e) => console.error('[hooked] extensions:', e?.message || e));

if (!dev || process.env.HOOKED_MODE) {
  const settings = readSettings();
  // Settings-driven background loops (git sync of hooked's own checkout, auto tags). They used
  // to start from GET /api/settings, i.e. only once a browser had loaded the page — a service nobody
  // opened a browser on never ran them. Idempotent; POST /api/settings re-applies them on change.
  applyGitSyncSetting(settings);
  // Sessions live in this process, so a restart kills them all. Bring back the ones that were being
  // driven when we last stopped, then keep the snapshot current for the next restart. They are
  // resumed once engines and extensions are loaded: an external provider needs its engine module,
  // and the tools a session gets are decided at its launch.
  // Then the extensions' afterResume (Flows adopts its runs once their sessions are back).
  Promise.all([enginesReady, extensionsReady]).finally(() => {
    try {
      resumeDrivenSessions((_, r) => {
        if (r && (r.resumed || r.failed?.length)) console.log(`[hooked] resume: ${r.resumed} session(s) back`);
        for (const f of r?.failed || []) console.error(`[hooked] resume: ${f.id}: ${f.error}`);
        extensionsAfterResume();
      });
    } catch (e) {
      console.error('[hooked] resume:', e?.message || e);
      extensionsAfterResume();
    }
  });
  // A resume that never calls back must not leave the extensions without their afterResume
  // (Flows would never adopt its runs). It runs once: a later call is a no-op.
  extensionsReady.finally(() => setTimeout(() => extensionsAfterResume(), 120_000).unref());
  startDrivenSnapshot();
}
// A bare `npm run live` resumes nothing: the extensions' afterResume runs once they are loaded.
else extensionsReady.finally(() => extensionsAfterResume());

// The auto-compact scheduler runs whatever the deployment (an ad hoc `npm run live` included): it
// is a no-op until the feature is switched on, and every tick reads the setting (settings →
// autoCompact).
startAutoCompactScheduler();
// Scheduled tasks inside sessions: their extension everywhere, the firing loop in the service only.
startSessionSchedules({ service: !dev || !!process.env.HOOKED_MODE });

// Exposed beyond loopback with no authentication: say so loudly, but keep starting (phones and
// tablets pair over HOST=0.0.0.0). adapter-node listens on HOST, 0.0.0.0 when unset; a bare Vite
// dev server stays on localhost unless told otherwise.
{
  const host = dev ? process.env.HOST : (process.env.HOST ?? '0.0.0.0');
  const warning = accessControlOn() ? exposureWarning(host, authMode()) : null;
  if (warning) console.warn(warning);
}


// Authentication (settings → auth, server/auth.js). With auth 'off' every request goes through as
// before; `locals.principal` is still filled when the request carries credentials.
async function guard(event, path) {
  const mode = authMode();
  let principal = null;
  try {
    principal = await authenticate(event, mode);
  } catch (e) {
    // Auth off must never break a request; auth on fails closed (principal stays null).
    console.warn('[hooked] authentication error:', e?.message || e);
  }
  event.locals.principal = principal;
  rememberRequest(event, principal);
  const h = event.request.headers;
  const d = guardDecision({
    mode,
    method: event.request.method,
    pathname: guardPath(path),
    principal,
    origin: h.get('origin'),
    referer: h.get('referer'),
    host: h.get('host'),
    forwardedHost: h.get('x-forwarded-host'),
  });
  if (d.allow) return null;
  // X-Hooked-Auth tells the dashboard to go to the login page (src/lib/api.js).
  return new Response(JSON.stringify({ ok: false, error: d.error, auth: mode }), {
    status: d.status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Hooked-Auth': mode },
  });
}

// Multi-machine hub (server/remoteRoute.js): an /api request that names a session of another
// machine is answered by that machine, streamed back as is. Only asked once a session source is
// registered (the hub extension with a machine), so a hooked without machines never reads a body here.
const driveOn = () => flagOn(readSettings(), 'multiMachineDrive');
const routeRemote = (event, path) => routeRemoteRequest(event, {
  path,
  ownerOf,
  sourceRequest,
  labelOf: (id) => listSessionSources().find((s) => s.id === id)?.label,
  drive: driveOn,
});
// With driving on, the per-session maps (tags, session meta) are answered merged across machines,
// so a write to a remote session's tags or archive flag shows up in the hub's list.
const mergeMaps = (event, response, path) => withMergedMap(path, response, event.locals?.remoteNode ?? null, {
  ownerOf,
  sourceRequest,
  nodes: () => listSessionSources().filter((s) => s.status === 'online').map((s) => s.id),
  localMap: (key) => (key === 'tags' ? readTags() : readSessionMeta()),
  ifNoneMatch: event.request.headers.get('if-none-match'),
});
// A machine's tick means its maps may have changed (server/remoteRoute.js caches them). Subscribed
// once per process (pinned: a Vite re-execution must not stack listeners).
globalThis[Symbol.for('hooked.remoteRoute.tickSub')] ??= onSourceTick((node) => invalidateMachineMaps(node));
const routed = async (event, resolve, path) => {
  if (!hasSessionSources()) return resolve(event);
  const response = (await routeRemote(event, path)) || await resolve(event);
  if (!mergedMapKey(path) || event.locals?.principal?.kind === 'node' || !driveOn()) return response;
  return mergeMaps(event, response, path);
};

// adapter-node does not compress responses, and the dashboard polls JSON that is mostly repetitive
// text (transcripts, file changes): gzip turns several MB per refresh into a few hundred KB, which
// matters as soon as hooked is viewed over Wi-Fi. SSE streams are left alone (they must flush).
const MIN_COMPRESS = 1024;
export async function handle({ event, resolve }) {
  // Every decision below is made on the path the router will use (server/auth.js routedPath):
  // a percent-encoded `/%61pi/…` must be guarded as the /api/… it reaches.
  const path = routedPath(event.url.pathname);
  if (path === null) return new Response('Bad Request', { status: 400 });
  // A hub's per-machine API (`/n/<node>/api/…`) is routed by SvelteKit like /api/*.
  const api = guardPath(path).startsWith('/api/');
  // Access control off (feature flag, server/auth.js): its API does not exist. Settings are only
  // read for those paths, so other requests pay nothing.
  if (api && isAccessControlPath(path) && !accessControlOn()) {
    return new Response(JSON.stringify({ ok: false, error: 'access control is off (Settings → Feature flags)' }), {
      status: 404, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }
  const denied = await guard(event, path);
  if (denied) return denied;
  // Every page is the web app (server/webApp.js); SvelteKit only routes the API. The app is public
  // code: it signs in on its own when the API answers 401 with X-Hooked-Auth.
  if (!api) return (await webAppResponse(event.request, event.url.pathname)) ?? resolve(event);
  // Before the first routing decision, learn this hooked's own session ids once: a local session must
  // never be routed to a machine announcing the same id (server/sessionSources.js).
  if (hasSessionSources() && !localIdsKnown()) {
    try { mergeRemoteSessions(await buildSessionsWarm()); } catch (_) { /* routing stays conservative */ }
  }
  const response = await routed(event, resolve, path);
  if (!path.startsWith('/api/')) return response;
  if (response.status === 304 || !response.body || response.headers.has('content-encoding')) return response;
  if (!/\bgzip\b/.test(event.request.headers.get('accept-encoding') || '')) return response;
  if (!/^application\/json/.test(response.headers.get('content-type') || '')) return response;
  const raw = Buffer.from(await response.arrayBuffer());
  const headers = new Headers(response.headers);
  headers.append('Vary', 'Accept-Encoding');
  if (raw.length < MIN_COMPRESS) return new Response(raw, { status: response.status, headers });
  const body = await gzip(raw, { level: 5 });
  headers.set('Content-Encoding', 'gzip');
  headers.set('Content-Length', String(body.length));
  // A compressed body is a different representation: keep the validator weak so it still matches.
  const etag = headers.get('etag');
  if (etag && !etag.startsWith('W/')) headers.set('ETag', 'W/' + etag);
  return new Response(body, { status: response.status, headers });
}
