import { promisify } from 'node:util';
import { gzip as gzipCb } from 'node:zlib';
import { dev } from '$app/env';
import { readSettings, resumeDrivenSessions, startDrivenSnapshot, installShutdownHook, startAutoCompactScheduler, applyGitSyncSetting, loadExternalEngines, bootExtensions, extensionsAfterResume, setExtensionsNotifier, startSessionSchedules, webAppResponse } from '#lib/server/core.js';
import { broadcastEvent } from '#lib/server/live.js';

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
    try { resumeDrivenSessions(() => extensionsAfterResume()); } catch (e) {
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

// adapter-node does not compress responses, and the dashboard polls JSON that is mostly repetitive
// text (transcripts, file changes): gzip turns several MB per refresh into a few hundred KB, which
// matters as soon as hooked is viewed over Wi-Fi. SSE streams are left alone (they must flush).
const MIN_COMPRESS = 1024;
export async function handle({ event, resolve }) {
  // Every page is the web app (server/webApp.js); SvelteKit only routes the API.
  if (!event.url.pathname.startsWith('/api/')) return (await webAppResponse(event.request, event.url.pathname)) ?? resolve(event);
  const response = await resolve(event);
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
