/*
 * Pull request approvals: the gate a session goes through before `gh pr create`.
 *
 * The hooked MCP tool `request_pr_approval` POSTs the PR it is about to open to /api/pr-approval
 * and the request stays open until the user decides. Meanwhile the PR is:
 *   - a pending ask of kind `pr` on the session (when the session is driven and has no other ask),
 *     so the web dashboard shows its card and the session reads as waiting for you;
 *   - an entry of this registry, broadcast to the desktop app, which opens its PR window.
 * The first answer wins (web card, desktop window, interrupt, session end, or the tool call going
 * away). The answer carries the title and body the user may have edited.
 */
import { agentSession, notifyAgent } from './agent.js';

const DECISIONS = ['open', 'draft', 'denied', 'aborted'];
const REF_RE = /^[A-Za-z0-9._/@+-]{1,200}$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;

const g = globalThis;
// globalThis: survives Vite's module reloads in dev, like the SSE client set (live.js).
const reg = (g.__hookedPrApprovals ??= { pending: new Map(), seq: 0, listeners: new Set() });

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function sanitizeRequest(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const repo = str(o.repo, 201);
  const head = str(o.head, 200);
  const base = str(o.base, 200);
  const workdir = str(o.workdir, 4096);
  return {
    repo: REPO_RE.test(repo) ? repo : '',
    head: REF_RE.test(head) ? head : '',
    base: REF_RE.test(base) ? base : '',
    title: str(o.title, 300),
    body: typeof o.body === 'string' ? o.body.slice(0, 60_000) : '',
    context: str(o.context, 500),
    workdir: workdir.startsWith('/') ? workdir : '',
    draft: o.draft === true,
  };
}

// What a client sees of an entry (no resolver).
function view(e) {
  return { id: e.id, session: e.session, createdAt: e.createdAt, ...e.pr };
}

function changed(e, closed) {
  for (const fn of reg.listeners) { try { fn(view(e), closed); } catch (_) {} }
}

// Called with (approval, closed) whenever one opens or closes. Returns the unsubscribe function.
function onPrApprovalChange(fn) {
  reg.listeners.add(fn);
  return () => reg.listeners.delete(fn);
}

// The generic resolutions of a pending ask (interrupt, session end, a selection on the card)
// mapped to a decision.
function fromAskResponse(resp) {
  if (!resp) return { decision: 'aborted' };
  if (DECISIONS.includes(resp.decision)) return resp;
  if (resp.behavior === 'deny') return { decision: 'denied', note: resp.message || '' };
  return { decision: 'aborted' };
}

// Opens an approval and resolves with { decision, title, body, note } once someone decides.
// `signal` aborts it (the tool call went away).
function requestPrApproval({ sessionId = null, input, signal = null }) {
  const pr = sanitizeRequest(input);
  const id = `pr-${Date.now().toString(36)}-${(++reg.seq).toString(36)}`;
  const st = sessionId ? agentSession(sessionId) : null;
  if (st && !pr.workdir && st.cwd) pr.workdir = st.cwd;
  return new Promise((resolve) => {
    const e = { id, session: sessionId, createdAt: Date.now(), pr, done: false };
    e.finish = (answer) => {
      if (e.done) return;
      e.done = true;
      reg.pending.delete(id);
      if (st && st.pendingAsk && st.pendingAsk.id === id) {
        st.pendingAsk = null;
        st.sdkState = 'running';
        st.busy = true;
        notifyAgent(st);
      }
      const a = answer || {};
      resolve({
        decision: DECISIONS.includes(a.decision) ? a.decision : 'aborted',
        title: typeof a.title === 'string' && a.title.trim() ? a.title.trim().slice(0, 300) : pr.title,
        body: typeof a.body === 'string' ? a.body.slice(0, 60_000) : pr.body,
        note: typeof a.note === 'string' ? a.note.trim().slice(0, 4000) : '',
      });
      changed(e, true);
    };
    reg.pending.set(id, e);
    // The session's card. Another ask already pending (a permission asked by a parallel tool
    // call) keeps its place: the desktop window still shows the PR, and the web shows it once
    // that ask is answered (cf. prApprovalForSession).
    if (st && !st.pendingAsk) {
      st.pendingAsk = { kind: 'pr', id, pr: view(e), resolve: (resp) => e.finish(fromAskResponse(resp)) };
      st.sdkState = 'requires_action';
      st.busy = false;
      notifyAgent(st);
    }
    if (signal) {
      if (signal.aborted) return e.finish({ decision: 'aborted' });
      signal.addEventListener('abort', () => e.finish({ decision: 'aborted' }), { once: true });
    }
    changed(e, false);
  });
}

// An answer from a client. `title` / `body` replace the requested ones when given.
function answerPrApproval(id, { decision, title, body, note } = {}) {
  const e = reg.pending.get(id);
  if (!e) return { error: 'no pending pull request approval with this id', code: 404 };
  if (!['open', 'draft', 'denied'].includes(decision)) return { error: 'decision must be open, draft or denied', code: 400 };
  e.finish({ decision, title, body, note });
  return { ok: true };
}

function getPrApproval(id) {
  const e = reg.pending.get(id);
  return e ? view(e) : null;
}

function listPrApprovals() {
  return [...reg.pending.values()].map(view).sort((a, b) => a.createdAt - b.createdAt);
}

// The session's oldest pending approval, for its card when it could not take the pending-ask slot.
function prApprovalForSession(sessionId) {
  if (!sessionId) return null;
  return listPrApprovals().find((a) => a.session === sessionId) || null;
}

// What the agent reads back.
function prDecisionText(r) {
  const note = r.note ? `\n\nThe user's note: ${r.note}` : '';
  if (r.decision === 'open' || r.decision === 'draft') {
    return [
      `The user approved this pull request${r.decision === 'draft' ? ' as a draft' : ''}.`,
      `Open it now with \`gh pr create${r.decision === 'draft' ? ' --draft' : ''}\`, using exactly this title and body (the user may have edited them).`,
      '',
      `Title: ${r.title}`,
      '',
      'Body:',
      r.body || '(empty)',
    ].join('\n') + note;
  }
  if (r.decision === 'denied') return 'The user denied this pull request. Do not open it. Wait for a new instruction.' + note;
  return 'Nobody answered: the approval was cancelled (interrupt, session end or hooked restart). Do not open the pull request. Wait for a new instruction.' + note;
}

export {
  sanitizeRequest as sanitizePrRequest, requestPrApproval, answerPrApproval, listPrApprovals, getPrApproval,
  prApprovalForSession, onPrApprovalChange, prDecisionText,
};
