/*
 * The generic sign-in seam: the `accounts` capability and scope in the provider list,
 * /api/provider-accounts dispatching to the engine's hook (an ACP provider on the fake agent), the
 * /api/pi-accounts alias keeping its shape, and shutdown going through every engine's hook.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-provider-accounts-'));
process.env.HOOKED_DATA_DIR = path.join(TMP, 'data');
process.env.HOOKED_PROJECTS_DIR = path.join(TMP, 'projects');
process.env.HOOKED_AGENT_SESSIONS_DIR = path.join(TMP, 'journals');
process.env.HOOKED_NO_RESUME = '1';
process.env.HOOKED_PI_BIN = path.join(TMP, 'no-pi');
fs.mkdirSync(process.env.HOOKED_PROJECTS_DIR, { recursive: true });
fs.mkdirSync(process.env.HOOKED_DATA_DIR, { recursive: true });
// The login shell's environment is not what is tested here.
globalThis[Symbol.for('hooked.agent.loginEnv')] = Promise.resolve({});
const AGENT = path.join(import.meta.dirname, 'fixtures', 'acp', 'fake-agent.cjs');
const STATE = path.join(TMP, 'auth.json');

let reg, settings, route, piRoute, shutdown, acp;
beforeAll(async () => {
  settings = await import('../server/settings.js');
  reg = await import('../server/providers.js');
  route = await import('../src/routes/api/provider-accounts/+server.js');
  piRoute = await import('../src/routes/api/pi-accounts/+server.js');
  shutdown = await import('../server/shutdown.js');
  ({ acpAccounts: acp } = await import('../server/acpAccounts.js'));
  settings.writeSettings({
    providers: {
      claude: 'on',
      pi: 'on',
      mistral: { engine: 'pi', label: 'Mistral', models: ['mistral/*'], enabled: 'on' },
      vibe: { engine: 'acp', label: 'Vibe', command: process.execPath, args: [AGENT], env: { FAKE_ACP_AUTH: STATE }, enabled: 'on' },
      quiet: { engine: 'acp', label: 'Quiet', command: process.execPath, args: [AGENT], enabled: 'on', capabilities: { accounts: false } },
    },
  });
});
afterAll(() => { acp.shutdown(); fs.rmSync(TMP, { recursive: true, force: true }); });

const get = (q) => route.GET({ url: new URL('http://x/api/provider-accounts' + q) });
const post = (body) => route.POST({ request: new Request('http://x/api/provider-accounts', { method: 'POST', body: JSON.stringify(body) }) });

describe('provider accounts', () => {
  it('exposes the capability and a shared scope per login store', () => {
    const list = Object.fromEntries(reg.providerList().map((p) => [p.id, p]));
    expect(list.claude.capabilities.accounts).toBe(false);
    expect(list.claude.accountsScope).toBeNull();
    expect(list.pi.capabilities.accounts).toBe(true);
    expect(list.mistral.accountsScope).toBe(list.pi.accountsScope);
    expect(list.vibe.accountsScope).toBe('acp:vibe');
    expect(list.quiet.accountsScope).toBeNull();
    expect(reg.accountsFor('quiet')).toBeNull();
    expect(reg.accountsFor('claude')).toBeNull();
    expect(reg.accountsFor('vibe').accounts).toBe(acp);
  });

  it('lists, signs in and signs out an ACP provider through the route', async () => {
    fs.rmSync(STATE, { force: true });
    expect((await get('?provider=claude')).status).toBe(404);
    const listed = await (await get('?provider=vibe&fresh=1')).json();
    expect(listed).toMatchObject({ provider: 'vibe', available: true, accounts: [{ id: 'agent', status: 'not_ready', login: true }] });
    const started = await (await post({ provider: 'vibe', action: 'login', account: 'agent' })).json();
    expect(started.ok).toBe(true);
    expect(started.login.url).toMatch(/^https:\/\/auth\.example\.test\//);
    // The first `complete` fails like Vibe's POLL_FAILED; the retry waits 20 s, so cancel instead.
    const cancelled = await (await post({ provider: 'vibe', action: 'login-cancel', id: started.login.id })).json();
    expect(cancelled.login).toMatchObject({ done: true, ok: false });
    expect((await post({ provider: 'vibe', action: 'login-status', id: 'nope' })).status).toBe(404);
    fs.writeFileSync(STATE, JSON.stringify({ signedIn: true }));
    expect(await (await post({ provider: 'vibe', action: 'logout', account: 'agent' })).json()).toEqual({ ok: true, message: 'Signed out.' });
    expect((await post({ provider: 'vibe', action: 'bogus' })).status).toBe(400);
  });

  it('keeps the /api/pi-accounts shape', async () => {
    const r = await (await piRoute.GET({ url: new URL('http://x/api/pi-accounts') })).json();
    expect(r.profiles[0]).toEqual({ key: 'pi', label: 'Pi', dir: expect.any(String), available: false, providers: [], known: [] });
    const bad = await piRoute.POST({ request: new Request('http://x/api/pi-accounts', { method: 'POST', body: JSON.stringify({ action: 'login', profile: 'pi', provider: 'Not Valid' }) }) });
    expect(bad.status).toBe(400);
  });

  it('lists pi through the generic hook', async () => {
    const r = await (await get('?provider=mistral')).json();
    expect(r).toMatchObject({ provider: 'mistral', available: false, accounts: [] });
    expect(r.note).toMatch(/pi is not installed/);
  });

  it('cancels every engine\'s pending sign-ins at shutdown', async () => {
    fs.rmSync(STATE, { force: true });
    const s = await acp.login(reg.getProvider('vibe'), { env: process.env });
    const freed = shutdown.shutdownNow({ exitGraceMs: 0 });
    expect(freed.logins).toBeGreaterThanOrEqual(1);
    expect(acp.loginState(s.id).done).toBe(true);
  });
});
