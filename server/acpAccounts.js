/*
 * Sign-in of ACP agents (the `accounts` hook of server/engines/acp.js), for any agent that
 * advertises `authMethods`. Each action runs on a dedicated agent process, killed at the end.
 *
 * - A delegated browser method (`browser-auth-delegated`, offered because `initialize` advertises
 *   it in `clientCapabilities._meta`) hands back a URL for the dashboard; a background loop then
 *   calls `complete` on the same process until it succeeds, the link expires or the user cancels.
 * - Any other plain method gets a single `authenticate`.
 * - Status reads the `_auth/status` extension when the agent answers it, else stays unknown.
 * - Sign-out is the standard `logout` when advertised (`agentCapabilities.auth.logout`), else the
 *   `_auth/signOut` extension.
 */
import crypto from 'node:crypto';
import os from 'node:os';
import { AcpClient, commandOf } from './engines/acpClient.js';
import { providerEnv } from './providerConfig.js';

const DELEGATED = 'browser-auth-delegated';
const STATUS_TTL_MS = 60_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const RETRY_MS = 20_000;
// Vibe keeps the attempt pending on these (Mistral rate-limits its 3 s polling after ~40 s).
const TRANSIENT = /could not be retrieved|failed to exchange|rate.?limit|too many requests|\b429\b|temporar/i;

const REG = (globalThis[Symbol.for('hooked.acpAccounts')] ??= { logins: new Map(), status: new Map() });

const bad = (msg) => Object.assign(new Error(msg), { code: 400 });
const labelOf = (provider) => provider.label || provider.id;
const metaOf = (r) => (r && r._meta && r._meta[DELEGATED]) || {};

async function baseEnv(opts) {
  if (opts && opts.env) return opts.env;
  const { loginEnv } = await import('./agent.js');
  return { ...process.env, ...(await loginEnv()) };
}

// A fresh agent process, initialized with the delegated sign-in flag.
async function connect(provider, opts) {
  const cmd = commandOf(provider);
  if (!cmd) throw bad(`provider ${provider.id} has no \`command\``);
  const env = providerEnv(await baseEnv(opts), provider);
  const client = new AcpClient(cmd, Array.isArray(provider.args) ? provider.args : [], { cwd: os.homedir(), env });
  try {
    const init = await client.call('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, _meta: { [DELEGATED]: true } },
      clientInfo: { name: 'hooked', version: '1' },
    }, 30_000);
    return { client, init: init || {} };
  } catch (e) {
    client.close();
    const tail = client.stderr ? ` — ${client.stderr.trim().split('\n').slice(-1)[0]}` : '';
    throw new Error(`${labelOf(provider)} did not start: ${(e && e.message) || e}${tail}`);
  }
}

// The method hooked can drive: delegated first, then any plain (`agent`) method.
export function pickAuthMethod(methods) {
  const list = (Array.isArray(methods) ? methods : []).filter((m) => m && typeof m.id === 'string');
  return list.find((m) => m.id === DELEGATED) || list.find((m) => !m.type || m.type === 'agent') || null;
}

async function readStatus(client) {
  try {
    const r = await client.call('_auth/status', {}, 15_000);
    if (r && typeof r.authenticated === 'boolean') {
      return { status: r.authenticated ? 'ready' : 'not_ready', detail: r.authState ? String(r.authState).replace(/_/g, ' ') : null, signOut: r.signOutAvailable !== false };
    }
  } catch (_) { /* not an extension this agent has */ }
  return { status: 'unknown', detail: null, signOut: false };
}

const logoutAdvertised = (init) => !!(init.agentCapabilities && init.agentCapabilities.auth && init.agentCapabilities.auth.logout);

async function list(provider, { fresh = false, ...opts } = {}) {
  const c = REG.status.get(provider.id);
  if (!fresh && c && Date.now() - c.at < STATUS_TTL_MS) return c.value;
  let conn;
  try { conn = await connect(provider, opts); } catch (e) {
    return { available: false, note: e.message, accounts: [] };
  }
  let value;
  try {
    const st = await readStatus(conn.client);
    const method = pickAuthMethod(conn.init.authMethods);
    const info = conn.init.agentInfo || {};
    value = {
      available: true,
      accounts: [{
        id: 'agent',
        label: info.title || info.name || labelOf(provider),
        status: st.status,
        detail: st.detail,
        login: !!method,
        apiKey: false,
        logout: st.status !== 'not_ready' && (logoutAdvertised(conn.init) || st.signOut),
      }],
      hint: method ? null : `${labelOf(provider)} offers no sign-in hooked can drive.`,
    };
  } finally {
    conn.client.close();
  }
  REG.status.set(provider.id, { at: Date.now(), value });
  return value;
}

function snapshot(e) {
  return {
    id: e.id, provider: e.provider, account: e.account, method: e.method,
    url: e.url, expiresAt: e.expiresAt, done: e.done, ok: e.ok,
    needsKey: false, needsPaste: false, output: e.message || '',
  };
}

function finish(e, ok, message) {
  if (e.done) return;
  e.done = true;
  e.ok = ok;
  if (message != null) e.message = message;
  clearTimeout(e.timer);
  clearTimeout(e.retry);
  REG.status.delete(e.provider);
  e.client.close();
}

const sleep = (e, ms) => new Promise((resolve) => {
  e.wake = resolve;
  e.retry = setTimeout(resolve, ms);
  e.retry.unref?.();
});

// `complete` blocks while the agent polls; a transient failure keeps the attempt, so back off and retry.
async function completeLoop(e, deadline, retryMs) {
  while (!e.done) {
    try {
      const r = await e.client.call('authenticate', { methodId: DELEGATED, _meta: { action: 'complete', attemptId: e.attemptId } }, 0);
      const d = metaOf(r);
      return finish(e, d.status ? d.status === 'completed' : !d.signInUrl, null);
    } catch (err) {
      if (e.done) return;
      const msg = (err && err.message) || String(err);
      if (!TRANSIENT.test(msg) || Date.now() + retryMs > deadline) return finish(e, false, msg);
      e.message = `${msg} Retrying…`;
      await sleep(e, retryMs);
    }
  }
}

async function login(provider, { retryMs = RETRY_MS, ...opts } = {}) {
  for (const [id, x] of REG.logins) {
    if (x.done && Date.now() - x.startedAt > 5 * 60_000) REG.logins.delete(id);
    else if (!x.done && x.provider === provider.id) cancel(id);
  }
  const { client, init } = await connect(provider, opts);
  const method = pickAuthMethod(init.authMethods);
  if (!method) { client.close(); throw bad(`${labelOf(provider)} offers no sign-in hooked can drive`); }
  const e = {
    id: crypto.randomUUID(), provider: provider.id, account: 'agent', method: method.id, client,
    url: null, expiresAt: null, attemptId: null, done: false, ok: null, message: null, startedAt: Date.now(),
  };
  REG.logins.set(e.id, e);
  client.onExit = (why) => finish(e, false, why);
  e.timer = setTimeout(() => finish(e, false, 'The sign-in timed out.'), LOGIN_TIMEOUT_MS);
  e.timer.unref?.();
  if (method.id !== DELEGATED) {
    e.message = `Waiting for ${method.name || method.id}…`;
    client.call('authenticate', { methodId: method.id }, 0)
      .then(() => finish(e, true, null), (err) => finish(e, false, (err && err.message) || String(err)));
    return snapshot(e);
  }
  try {
    const d = metaOf(await client.call('authenticate', { methodId: DELEGATED, _meta: { action: 'start' } }, 60_000));
    if (!d.signInUrl || !d.attemptId) { finish(e, false, 'The agent returned no sign-in link.'); return snapshot(e); }
    Object.assign(e, { url: d.signInUrl, attemptId: d.attemptId, expiresAt: d.expiresAt || null });
  } catch (err) {
    finish(e, false, (err && err.message) || String(err));
    return snapshot(e);
  }
  const deadline = Math.min(Date.parse(e.expiresAt) || Infinity, e.startedAt + LOGIN_TIMEOUT_MS);
  completeLoop(e, deadline, retryMs);
  return snapshot(e);
}

function loginState(id) {
  const e = REG.logins.get(String(id));
  return e ? snapshot(e) : null;
}

function cancel(id) {
  const e = REG.logins.get(String(id));
  if (!e) return null;
  finish(e, false, 'Cancelled.');
  if (e.wake) e.wake();
  return snapshot(e);
}

async function logout(provider, account, opts = {}) {
  const { client, init } = await connect(provider, opts);
  try {
    await client.call(logoutAdvertised(init) ? 'logout' : '_auth/signOut', {}, 30_000);
    return { ok: true, message: 'Signed out.' };
  } catch (err) {
    return { ok: false, message: (err && err.message) || String(err) };
  } finally {
    REG.status.delete(provider.id);
    client.close();
  }
}

function shutdown() {
  let n = 0;
  for (const [id, e] of REG.logins) if (!e.done && cancel(id)) n++;
  return n;
}

export const acpAccounts = {
  list,
  login,
  loginState,
  answer: (id) => loginState(id),
  cancel,
  logout,
  shutdown,
};
