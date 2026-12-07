import { json } from '@sveltejs/kit';
import { mcpFor, loginStatus, sendLoginInput, cancelLogin } from '#lib/server/core.js';
import { fail, readJson } from '#lib/server/respond.js';

// MCP servers of a project, through the `mcp` hook of the provider's engine (Claude: `claude mcp`,
// pi: its mcp.json files). `cwd` matters: project and local scopes are per-directory. A request
// without `provider` means Claude Code (desktop, Android). `cached=1`: the last result at once;
// `check=1`: the health check of an engine that lists its config first.
export async function GET({ url }) {
  const hook = mcpFor(url.searchParams.get('provider'));
  if (!hook) return json({ servers: [], diagnostics: [], unsupported: true });
  const opts = {
    cached: url.searchParams.get('cached') === '1',
    check: url.searchParams.get('check') === '1',
    // The account of a connection profile (its own servers and connectors, plus hooked's for it).
    profile: url.searchParams.get('profile') || null,
  };
  try {
    return json(await hook.mcp.list(hook.provider, url.searchParams.get('cwd'), opts));
  } catch (e) {
    return fail(400, e && e.message ? e.message : 'mcp lookup failed');
  }
}

// Everything that mutates or blocks: OAuth login (start / poll / paste back / cancel), logout,
// the per-server detail read, and the config edits of an engine that allows them.
export async function POST({ request }) {
  const body = await readJson(request);
  if (!body || typeof body.action !== 'string') return fail(400, 'action required');
  const { action, cwd, name, id, text, provider, scope, config } = body;
  const profile = typeof body.profile === 'string' && body.profile ? body.profile : null;
  const hook = mcpFor(provider);
  const method = { get: 'get', save: 'save', remove: 'remove', 'migrate-legacy': 'migrate', login: 'login', logout: 'logout' }[action];
  if (method && !(hook && typeof hook.mcp[method] === 'function')) return fail(400, `${action} is not supported by this provider`);
  if (['get', 'login', 'logout'].includes(action) && !name) return fail(400, 'name required');
  try {
    switch (action) {
      case 'get':
        return json({ ok: true, ...(await hook.mcp.get(hook.provider, cwd, name, { profile })) });
      case 'save':
        return json(await hook.mcp.save(hook.provider, { cwd, scope, name, config }));
      case 'remove':
        return json(await hook.mcp.remove(hook.provider, { cwd, scope, name }));
      case 'migrate-legacy':
        return json(await hook.mcp.migrate(hook.provider, { cwd }));
      case 'logout':
        return json(await hook.mcp.logout(hook.provider, cwd, name, { profile }));
      case 'login':
        return json({ ok: true, login: await hook.mcp.login(hook.provider, cwd, name, { profile }) });
      case 'login-status': {
        const st = loginStatus(id);
        return st ? json({ ok: true, login: st }) : fail(404, 'unknown login');
      }
      case 'login-input': {
        const st = sendLoginInput(id, text);
        return st ? json({ ok: true, login: st }) : fail(404, 'unknown login');
      }
      case 'login-cancel': {
        const st = cancelLogin(id);
        return st ? json({ ok: true, login: st }) : fail(404, 'unknown login');
      }
      default:
        return fail(400, 'unknown action');
    }
  } catch (e) {
    return fail(500, e && e.message ? e.message : 'mcp command failed');
  }
}
