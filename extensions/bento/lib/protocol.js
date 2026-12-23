/*
 * Bento's runner protocol (bento-pm/bento, ADR-0011), as this extension speaks it: the calls, with
 * the agent's key, and the pure pieces that turn a hooked session into what Bento keeps. Plain fetch
 * against the documented routes, after the reference runner of Bento's TypeScript SDK
 * (sdk/typescript/src/runner.ts), which is not published.
 */

// Claiming this session takes nothing, but Bento still records the runner: how a machine shows as
// online in Bento without taking a session nobody picked.
export const NO_SESSION = '00000000-0000-0000-0000-000000000000';
export const LABELS = ['hooked'];
// Bento's limits are in bytes; a UTF-16 unit is at most 3 bytes of UTF-8.
const STEP_TEXT_MAX = Math.floor((16 * 1024) / 3);
const SESSION_TEXT_MAX = Math.floor(4096 / 3);
const U32 = 0xffffffff;

const clip = (s, max) => {
  const t = String(s || '').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
};

/** A Bento call failed: `status` is the HTTP status (0: unreachable). */
export class BentoError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** The routes a runner calls, with one agent's key. Each resolves with the JSON answer (null for a 204). */
export function bentoClient({ url, key, fetch = globalThis.fetch }) {
  const base = String(url || '').replace(/\/+$/, '');
  async function call(method, path, body) {
    let res;
    try {
      res = await fetch(base + path, {
        method,
        headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
    } catch (e) {
      throw new BentoError(0, `Bento is unreachable: ${e?.message || e}`);
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    if (!res.ok) throw new BentoError(res.status, data?.message || `Bento answered ${res.status}`);
    return res.status === 204 ? null : data;
  }
  const ws = (w) => `/api/v1/workspaces/${encodeURIComponent(w)}`;
  // Every call on a claimed session carries its claim: once another claim took it, Bento answers 409.
  const s = (w, id, claim, rest = '') => `${ws(w)}/agent-sessions/${encodeURIComponent(id)}${rest}?claim=${encodeURIComponent(claim)}`;
  return {
    me: () => call('GET', '/api/v1/me'),
    // The agent's open sessions (pending, running, waiting), with their issues, the oldest first.
    sessions: (w) => call('GET', `${ws(w)}/agent-sessions`),
    claim: (w, body) => call('POST', `${ws(w)}/agent-sessions/claim`, body),
    heartbeat: (w, id, claim) => call('POST', s(w, id, claim, '/heartbeat')),
    steps: (w, id, claim, body) => call('POST', s(w, id, claim, '/steps'), body),
    report: (w, id, claim, body) => call('PATCH', s(w, id, claim), body),
    finish: (w, id, claim, body) => call('POST', s(w, id, claim, '/finish'), body),
    issue: (w, issue) => call('GET', `${ws(w)}/issues/${encodeURIComponent(issue)}`),
    comment: (w, issue, body) => call('POST', `${ws(w)}/issues/${encodeURIComponent(issue)}/comments`, { body }),
  };
}

/** The workspace and name an agent's key belongs to, from `GET /api/v1/me`. */
export function agentIdentity(me) {
  const list = Array.isArray(me?.workspaces) ? me.workspaces : [];
  const ws = list.find((w) => w.id === me?.current_workspace) || list[0];
  if (!ws) throw new Error('this key belongs to no workspace');
  return { workspace: ws.id, workspaceName: ws.name || ws.url_key || ws.id, name: me.name || 'Agent' };
}

/** A runner name Bento accepts (1-64 characters, no whitespace), from a machine's id or host name. */
export function runnerName(raw) {
  const name = String(raw || '').trim().toLowerCase().replace(/\s+/g, '-').slice(0, 64);
  return name || 'hooked';
}

/** The first prompt of the session: the issue, and how to reach it. */
export function issuePrompt(issue) {
  const head = `${issue.identifier}: ${issue.title}`;
  const description = String(issue.description || '').trim();
  return [
    head,
    description,
    `This is the Bento issue ${issue.identifier}. Read it again with bento_issue, and write on it with bento_comment.`,
  ].filter(Boolean).join('\n\n');
}

/** The worktree's branch, named after the issue: `bento/eng-123`. */
export function branchFor(identifier, suffix = '') {
  const slug = String(identifier || 'issue').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'issue';
  return `bento/${slug}${suffix ? '-' + suffix : ''}`;
}

/**
 * Where the session is, for Bento: `running` while it works, `waiting` (with what for) when it waits on
 * a person, for a decision (a question, a plan, a permission) or for the next message.
 */
export function stateOf({ busy, ask }) {
  if (ask) {
    const q = ask.questions?.[0]?.question;
    const what = ask.kind === 'plan' ? 'A plan to approve'
      : ask.kind === 'permission' ? `Permission to use ${ask.toolName || 'a tool'}`
        : q || 'An answer to a question';
    return { status: 'waiting', waiting_for: clip(what, SESSION_TEXT_MAX) };
  }
  if (busy) return { status: 'running' };
  return { status: 'waiting', waiting_for: 'A reply in hooked' };
}

const sameState = (a, b) => !!a && !!b && a.status === b.status && (a.waiting_for || null) === (b.waiting_for || null);
export { sameState };

/** What a session used so far, from hooked's summary of it (its cost is priced by server/pricing.js). */
export function totalsOf(summary) {
  const u = summary?.usage || {};
  return {
    input: (u.input || 0) + (u.cacheCreate || 0) + (u.cacheRead || 0),
    output: u.output || 0,
    cost: Number(summary?.cost) || 0,
  };
}

const u32 = (n) => Math.max(0, Math.min(U32, Math.round(n) || 0));

/** Bento's usage for what was used since `before` (both from totalsOf). */
export function usageSince(now, before = { input: 0, output: 0, cost: 0 }) {
  return {
    input_tokens: u32(now.input - before.input),
    output_tokens: u32(now.output - before.output),
    cost_micros: u32((now.cost - before.cost) * 1e6),
  };
}

/** The step a turn makes: what the agent said last, and how many tools it called. */
export function turnSteps({ text, toolIters, at = new Date() }) {
  const tools = toolIters ? ` (${toolIters} tool call${toolIters === 1 ? '' : 's'})` : '';
  const said = clip(text, STEP_TEXT_MAX - tools.length);
  return [{ kind: 'turn', text: (said || 'A turn ended') + tools, at: at.toISOString() }];
}

/** How a session ends for Bento: what it said last, its branch, and the pull request it linked. */
export function endOf({ reason, summary, branch, prLinks, parse }) {
  const pr = (prLinks || []).find((u) => parse(u)?.kind === 'pr') || null;
  return {
    status: reason === 'error' ? 'failed' : 'succeeded',
    ...(summary ? { summary: clip(summary, SESSION_TEXT_MAX) } : {}),
    ...(branch ? { branch } : {}),
    ...(pr ? { pull_request: pr } : {}),
  };
}

/** Pending sessions a machine may take: those whose `runs_on` its name and labels cover. */
export function fits(session, runner) {
  const have = new Set([runner.name, ...runner.labels]);
  return (session.runs_on || []).every((l) => have.has(l));
}
