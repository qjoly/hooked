/*
 * Bento's runner protocol (bento-pm/bento, ADR-0011), as this extension speaks it: the calls, with
 * the agent's key, and the pure pieces that turn a hooked session into what Bento keeps. Plain fetch
 * against the documented routes, after the reference runner of Bento's TypeScript SDK
 * (sdk/typescript/src/runner.ts), which is not published.
 */

export const LABELS = ['hooked'];
// Bento's limits are in bytes; a UTF-16 unit is at most 3 bytes of UTF-8.
const STEP_TEXT_MAX = Math.floor((16 * 1024) / 3);
const SESSION_TEXT_MAX = Math.floor(4096 / 3);
const CHOICE_MAX = Math.floor(200 / 3);
const CHOICES_MAX = 16;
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
    // A runner that waits for a person to pick a session stays listed online, taking nothing.
    presence: (w, runner) => call('POST', `${ws(w)}/runners/presence`, runner),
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

// The PR approval gate's card (server/agent.js answerPendingSelection), in its order.
const PR_CHOICES = ['Open', 'Draft', 'Deny'];
export const PLAN_CHOICES = ['Approve', 'Keep planning'];

const choicesOf = (labels) => labels.slice(0, CHOICES_MAX).map((l) => clip(l, CHOICE_MAX));

/**
 * Where the session is, for Bento: `running` while it works, `waiting` (with what for) when it waits on
 * a person, for a decision (a question, a plan, a permission) or for the next message. A card with
 * options sends them as `choices`, which a person picks from on the issue; a reply takes any text.
 * `card` (not sent) names the wait, so an answer from Bento reaches the card it was given for:
 * the pending ask's id.
 */
export function stateOf({ busy, ask }) {
  if (ask) {
    const qs = ask.questions || [];
    const q = qs[0]?.question;
    const what = ask.kind === 'plan' ? 'A plan to approve'
      : ask.kind === 'permission' ? `Permission to use ${ask.toolName || 'a tool'}`
        : ask.kind === 'pr' ? 'A pull request to approve'
          : q || 'An answer to a question';
    const labels = ask.kind === 'plan' ? PLAN_CHOICES
      : ask.kind === 'pr' ? PR_CHOICES
        : qs.length === 1 && !qs[0].multiSelect ? (qs[0].options || []).map((o) => o.label).filter(Boolean) : [];
    return {
      status: 'waiting', waiting_for: clip(what, SESSION_TEXT_MAX),
      ...(labels.length ? { choices: choicesOf(labels) } : {}),
      card: { kind: ask.kind, id: String(ask.id ?? ask.kind) },
    };
  }
  if (busy) return { status: 'running' };
  return { status: 'waiting', waiting_for: 'A reply in hooked', card: { kind: 'reply', id: 'reply' } };
}

/** What a state sends to Bento: all but its card. */
export const reportOf = ({ card, ...body }) => body;

const sameState = (a, b) => !!a && !!b && a.status === b.status && (a.waiting_for || null) === (b.waiting_for || null)
  && (a.card?.id || null) === (b.card?.id || null);
export { sameState };

/**
 * How an answer from Bento reaches hooked's card, through hooked's own API (the path a person's
 * click takes): `{ path, body }` for `/api/reply` or `/api/plan`, null when it fits no choice.
 */
export function answerCall(sid, card, choices, answer) {
  const i = (choices || []).indexOf(answer);
  if (card.kind === 'reply') return { path: '/api/reply', body: { id: sid, text: answer } };
  if (card.kind === 'plan') return i < 0 ? null : { path: '/api/plan', body: { id: sid, action: ['approve', 'keep'][i] } };
  if (i >= 0) return { path: '/api/reply', body: { id: sid, selections: [{ multi: false, indices: [i] }] } };
  // Any text for a question: its free-text answer. A permission or a PR card takes a choice only.
  return card.kind === 'question' ? { path: '/api/reply', body: { id: sid, text: answer } } : null;
}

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
