// A real extension context for the tests (server/ext/context.js), installed the way start() does.
// HOOKED_DATA_DIR must be set first (hooked's paths are read once): a temporary one when the test
// file did not set its own (vitest.config.mjs points it at the shared, read-only test/fixtures/data). `over` replaces names, e.g. principalOf to fake the guard.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export async function installHubContext(over = {}) {
  const shared = path.join(import.meta.dirname, '..', '..', '..', 'test', 'fixtures', 'data');
  if (!process.env.HOOKED_DATA_DIR || path.resolve(process.env.HOOKED_DATA_DIR) === shared) process.env.HOOKED_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-hub-test-'));
  const { buildContext } = await import('../../../server/ext/context.js');
  const { useHubContext } = await import('../server/core.js');
  const ctx = { ...buildContext({ id: 'hub', service: false }), ...over };
  useHubContext(ctx);
  return ctx;
}

// The routes of api.js called the way the core does (server/extensions.js), from a SvelteKit-like
// event: the guard's view of the caller (principal, address) is recorded first, as
// src/hooks.server.js does, then the route of the event's /api/hub/<rest> runs. Any property of the
// returned object is that dispatcher, so a test may keep naming the route it calls.
export async function hubApi(ctx) {
  const routes = (await import('../api.js')).default(ctx);
  const { rememberRequest } = await import('../../../server/auth.js');
  const { matchRoute } = await import('../../../server/extensions.js');
  const dispatch = async (event) => {
    rememberRequest(event, event.locals?.principal ?? null);
    const rest = event.url.pathname.replace(/^\/api\/hub\/?/, '');
    const m = matchRoute(routes, rest);
    if (!m) return Response.json({ ok: false, error: 'not found' }, { status: 404 });
    const h = m.route[event.request.method];
    if (typeof h !== 'function') return Response.json({ ok: false, error: 'method not allowed' }, { status: 405 });
    return h(event.request, ctx, m.params);
  };
  return new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : dispatch) });
}
