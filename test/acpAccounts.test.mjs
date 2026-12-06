/*
 * ACP sign-in (server/acpAccounts.js, the acp engine's `accounts` hook) against the fake agent in
 * its Vibe-like auth mode: status through `_auth/status`, the delegated browser flow (URL, then
 * `complete` with arguments in `_meta`, retried after Vibe's POLL_FAILED), cancel, sign-out through
 * `_auth/signOut` or the standard `logout`, a plain method, and the -32000 refusal of session/new.
 * Every agent process must be gone once an action ends.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-acp-auth-'));
process.env.HOOKED_AGENT_SESSIONS_DIR = path.join(TMP, 'journals');
const AGENT = path.join(import.meta.dirname, 'fixtures', 'acp', 'fake-agent.cjs');
const LOG = path.join(TMP, 'agent.log');
const STATE = path.join(TMP, 'auth.json');

let acpAccounts, pickAuthMethod, acpEngine;
beforeAll(async () => {
  ({ acpAccounts, pickAuthMethod } = await import('../server/acpAccounts.js'));
  ({ acpEngine } = await import('../server/engines/acp.js'));
});
afterAll(() => { acpAccounts.shutdown(); fs.rmSync(TMP, { recursive: true, force: true }); });

const provider = (extra = {}) => ({
  id: 'fake', engine: 'acp', label: 'Fake', command: process.execPath, args: [AGENT],
  env: { FAKE_ACP_LOG: LOG, FAKE_ACP_AUTH: STATE, ...extra },
});
const opts = { env: process.env };
const lines = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };

async function until(fn, ms = 10_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}
const allGone = () => until(() => lines().filter((l) => l.note === 'pid').every((l) => !alive(l.pid)), 5000);

describe('ACP accounts', () => {
  it('prefers the delegated method, then a plain agent method', () => {
    expect(pickAuthMethod([{ id: 'browser-auth' }, { id: 'browser-auth-delegated' }]).id).toBe('browser-auth-delegated');
    expect(pickAuthMethod([{ id: 'key', type: 'env_var' }, { id: 'browser-auth' }]).id).toBe('browser-auth');
    expect(pickAuthMethod([{ id: 'setup', type: 'terminal' }])).toBeNull();
    expect(pickAuthMethod(undefined)).toBeNull();
  });

  it('is the acp engine hook, with the capability on', () => {
    expect(acpEngine.accounts).toBe(acpAccounts);
    expect(acpEngine.capabilities.accounts).toBe(true);
  });

  it('lists a signed-out agent through _auth/status, then kills it', async () => {
    fs.rmSync(STATE, { force: true });
    const r = await acpAccounts.list(provider(), { fresh: true, ...opts });
    expect(r.available).toBe(true);
    expect(r.accounts).toEqual([{ id: 'agent', label: 'Fake Agent', status: 'not_ready', detail: 'missing api key', login: true, apiKey: false, logout: false }]);
    expect(lines().some((l) => l.dir === 'in' && l.method === 'initialize' && l.params.clientCapabilities._meta['browser-auth-delegated'] === true)).toBe(true);
    expect(await allGone()).toBe(true);
  });

  it('refuses a session while signed out, with the auth flag and Accounts in the error', async () => {
    const st = { id: null, provider: 'fake', engine: 'acp', providerConfig: provider(), cwd: TMP, busy: false, pendingAsk: null };
    await new Promise((resolve) => acpEngine.driver.start(st, { env: process.env }, {
      setLive() {}, persistLaunch() {}, emit() {}, done: resolve, failStartup: resolve, hookedMcp: () => null,
    }));
    expect(st.authRequired).toBe(true);
    expect(st.error).toMatch(/not signed in: sign in from Accounts/);
    expect(st.error).not.toMatch(/terminal/);
  });

  it('signs in through the delegated flow, retrying after POLL_FAILED', async () => {
    fs.rmSync(STATE, { force: true });
    fs.rmSync(LOG, { force: true });
    const s = await acpAccounts.login(provider(), { retryMs: 50, ...opts });
    expect(s.url).toMatch(/^https:\/\/auth\.example\.test\/sign-in\?complete_token=/);
    expect(s.done).toBe(false);
    expect(s.expiresAt).toBeTruthy();
    expect(await until(() => acpAccounts.loginState(s.id).done)).toBe(true);
    expect(acpAccounts.loginState(s.id).ok).toBe(true);
    const completes = lines().filter((l) => l.dir === 'in' && l.method === 'authenticate' && l.params._meta?.action === 'complete');
    expect(completes.length).toBe(2);
    expect(completes.every((l) => l.params._meta.attemptId === 'att-1' && !('attemptId' in l.params))).toBe(true);
    expect(await allGone()).toBe(true);
    const r = await acpAccounts.list(provider(), opts);
    expect(r.accounts[0]).toMatchObject({ status: 'ready', logout: true });
  });

  it('cancels a delegated sign-in and kills its agent', async () => {
    fs.rmSync(STATE, { force: true });
    fs.rmSync(LOG, { force: true });
    const s = await acpAccounts.login(provider(), { retryMs: 30_000, ...opts });
    expect(s.url).toBeTruthy();
    // First complete fails (POLL_FAILED): the loop now waits 30 s before retrying.
    expect(await until(() => /Retrying/.test(acpAccounts.loginState(s.id).output))).toBe(true);
    const c = acpAccounts.cancel(s.id);
    expect(c).toMatchObject({ done: true, ok: false });
    expect(await allGone()).toBe(true);
    expect(fs.existsSync(STATE)).toBe(false);
  });

  it('signs out through _auth/signOut, or logout when advertised', async () => {
    fs.writeFileSync(STATE, JSON.stringify({ signedIn: true }));
    fs.rmSync(LOG, { force: true });
    expect(await acpAccounts.logout(provider(), 'agent', opts)).toEqual({ ok: true, message: 'Signed out.' });
    expect(lines().some((l) => l.method === '_auth/signOut')).toBe(true);
    fs.writeFileSync(STATE, JSON.stringify({ signedIn: true }));
    fs.rmSync(LOG, { force: true });
    expect((await acpAccounts.logout(provider({ FAKE_ACP_LOGOUT: '1' }), 'agent', opts)).ok).toBe(true);
    expect(lines().some((l) => l.method === 'logout')).toBe(true);
    expect(JSON.parse(fs.readFileSync(STATE, 'utf8')).signedIn).toBe(false);
    expect(await allGone()).toBe(true);
  });

  it('runs a single authenticate for a plain method', async () => {
    fs.rmSync(STATE, { force: true });
    fs.rmSync(LOG, { force: true });
    const s = await acpAccounts.login(provider({ FAKE_ACP_NO_DELEGATED: '1' }), opts);
    expect(s).toMatchObject({ method: 'browser-auth', url: null });
    expect(await until(() => acpAccounts.loginState(s.id).done)).toBe(true);
    expect(acpAccounts.loginState(s.id).ok).toBe(true);
    expect(lines().filter((l) => l.method === 'authenticate').map((l) => l.params)).toEqual([{ methodId: 'browser-auth' }]);
    expect(await allGone()).toBe(true);
  });

  it('reports an agent without the status extension as unknown, and one that fails to start', async () => {
    const r = await acpAccounts.list({ ...provider(), env: {} }, { fresh: true, ...opts });
    expect(r.accounts[0]).toMatchObject({ status: 'unknown', login: false, logout: false });
    expect(r.hint).toMatch(/no sign-in/);
    const bad = await acpAccounts.list({ id: 'nope', command: path.join(TMP, 'missing-bin'), args: [] }, { fresh: true, ...opts });
    expect(bad.available).toBe(false);
  });

  it('cancels pending sign-ins at shutdown', async () => {
    fs.rmSync(STATE, { force: true });
    fs.rmSync(LOG, { force: true });
    const s = await acpAccounts.login(provider(), { retryMs: 30_000, ...opts });
    expect(acpAccounts.shutdown()).toBe(1);
    expect(acpAccounts.loginState(s.id).done).toBe(true);
    expect(await allGone()).toBe(true);
  });
});
