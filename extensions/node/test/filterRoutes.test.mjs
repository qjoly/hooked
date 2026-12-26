/*
 * Every write route of the core is classified for the hub (server/filter.js): relayed (it acts on a
 * session), guarded by an `allow` key, or refused. A new route fails this test until it is placed,
 * so a write that configures this machine never slips through as "not blocked".
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { checkRequest, WRITE_ALLOWED, GUARDED } from '../server/filter.js';
const { installNodeContext } = await import('./context.mjs');
await installNodeContext();

const API = path.join(import.meta.dirname, '..', '..', '..', 'src', 'routes', 'api');

// Refused whatever `allow` says: this machine's configuration, accounts, identities and windows.
const REFUSED = [
  '/api/account', '/api/auth/login', '/api/auth/logout', '/api/auth/pair-codes', '/api/auth/pair',
  '/api/auth/password', '/api/auth/tokens', '/api/extensions', '/api/extensions/reload',
  '/api/extensions/settings', '/api/folders', '/api/github/approve', '/api/github/close', '/api/github/review', '/api/git',
  '/api/mcp', '/api/open-editor', '/api/open-ghostty', '/api/panel', '/api/pi-accounts', '/api/pick-folder', '/api/provider-accounts',
  '/api/plugins', '/api/profiles', '/api/providers', '/api/pr-watch', '/api/restore', '/api/settings',
];

function writeRoutes(dir = API, rel = '/api') {
  const out = [];
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    if (d.isDirectory()) { if (!d.name.startsWith('[')) out.push(...writeRoutes(path.join(dir, d.name), `${rel}/${d.name}`)); continue; }
    if (d.name !== '+server.js') continue;
    const src = fs.readFileSync(path.join(dir, d.name), 'utf8');
    if (/\b(POST|PUT|PATCH|DELETE)\b/.test(src.split('\n').filter((l) => l.startsWith('export')).join('\n'))) out.push(rel);
  }
  return out;
}

const ALL_ALLOWED = { terminal: true, runCommand: true, launch: true, bypassPermissions: true };

describe('the hub\'s writes on a node', () => {
  it('classify every write route of the core', () => {
    const routes = writeRoutes();
    expect(routes.length).toBeGreaterThan(30);
    const placed = (r) => WRITE_ALLOWED.includes(r) || GUARDED.some((g) => g.match(r)) || REFUSED.includes(r);
    expect(routes.filter((r) => !placed(r)), 'write routes nobody classified: add them to WRITE_ALLOWED, GUARDED or REFUSED').toEqual([]);
  });

  it('refuse the configuration routes even with every allow on, relay the session ones', () => {
    for (const r of REFUSED) expect(checkRequest({ method: 'POST', path: r }, { allow: ALL_ALLOWED, drive: true }), r).toMatchObject({ status: 403 });
    for (const r of WRITE_ALLOWED) expect(checkRequest({ method: 'POST', path: r }, { allow: {}, drive: true }), r).toBeNull();
  });

  it('refuse an extension\'s or an unknown write, open guarded ones only with their allow', () => {
    for (const r of ['/api/cron', '/api/flows/run', '/api/github/pr-watch', '/api/warmup', '/api/whatever']) {
      expect(checkRequest({ method: 'POST', path: r }, { allow: {}, drive: true }), r).toMatchObject({ status: 403 });
    }
    expect(checkRequest({ method: 'POST', path: '/api/fork' }, { allow: {}, drive: true })).toMatchObject({ error: expect.stringMatching(/launch/) });
    expect(checkRequest({ method: 'POST', path: '/api/fork' }, { allow: { launch: true }, drive: true })).toBeNull();
    // A Bento session the hub hands over is a launch; the rest of the Bento extension stays this machine's.
    expect(checkRequest({ method: 'POST', path: '/api/bento/run' }, { allow: {}, drive: true })).toMatchObject({ error: expect.stringMatching(/launch/) });
    expect(checkRequest({ method: 'POST', path: '/api/bento/run' }, { allow: { launch: true }, drive: true })).toBeNull();
    expect(checkRequest({ method: 'POST', path: '/api/bento/view' }, { allow: { launch: true }, drive: true })).toMatchObject({ status: 403 });
    expect(checkRequest({ method: 'POST', path: '/api/auto-approve' }, { allow: {}, drive: true })).toMatchObject({ error: expect.stringMatching(/bypassPermissions/) });
    expect(checkRequest({ method: 'GET', path: '/api/extensions' }, { allow: {}, drive: false })).toBeNull();
  });
});
