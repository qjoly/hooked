/*
 * Pull request approvals (server/prApprovals.js): the gate the request_pr_approval MCP tool waits
 * on. The first answer wins, whoever gives it: the web card, the desktop window, a selection on the
 * session's ask, an interrupt or the tool call going away.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const sessions = new Map();
vi.mock('../server/agent.js', () => ({
  agentSession: (id) => sessions.get(id) || null,
  notifyAgent: () => {},
}));

const {
  requestPrApproval, answerPrApproval, listPrApprovals, prApprovalForSession, onPrApprovalChange,
  prDecisionText, sanitizePrRequest,
} = await import('../server/prApprovals.js');

const input = { repo: 'qjoly/hooked', head: 'feat/x', base: 'main', title: 'Add x', body: 'Adds x.', context: 'main checkout' };
const entry = () => ({ id: 's1', cwd: '/tmp/repo', pendingAsk: null, sdkState: 'running', busy: true });

beforeEach(() => {
  sessions.clear();
  for (const a of listPrApprovals()) answerPrApproval(a.id, { decision: 'denied' });
});

describe('requestPrApproval', () => {
  it('takes the session ask slot and resolves with the edited title and body', async () => {
    const st = entry();
    sessions.set('s1', st);
    const p = requestPrApproval({ sessionId: 's1', input });
    expect(st.pendingAsk).toMatchObject({ kind: 'pr', pr: { repo: 'qjoly/hooked', head: 'feat/x', workdir: '/tmp/repo' } });
    expect(st.sdkState).toBe('requires_action');
    expect(prApprovalForSession('s1')).toMatchObject({ title: 'Add x' });
    const { id } = listPrApprovals()[0];
    expect(answerPrApproval(id, { decision: 'draft', title: 'Add x, edited', body: 'New body' })).toEqual({ ok: true });
    await expect(p).resolves.toEqual({ decision: 'draft', title: 'Add x, edited', body: 'New body', note: '' });
    expect(st.pendingAsk).toBe(null);
    expect(st.sdkState).toBe('running');
    expect(listPrApprovals()).toEqual([]);
  });

  it('maps an interrupt (deny on the ask) to denied', async () => {
    const st = entry();
    sessions.set('s1', st);
    const p = requestPrApproval({ sessionId: 's1', input });
    const r = st.pendingAsk.resolve;
    st.pendingAsk = null; // what interruptSession does before calling the resolver
    r({ behavior: 'deny', message: 'Interrupted from the hooked dashboard.' });
    await expect(p).resolves.toMatchObject({ decision: 'denied', title: 'Add x', note: 'Interrupted from the hooked dashboard.' });
  });

  it('maps a session end (null) to aborted', async () => {
    const st = entry();
    sessions.set('s1', st);
    const p = requestPrApproval({ sessionId: 's1', input });
    st.pendingAsk.resolve(null);
    await expect(p).resolves.toMatchObject({ decision: 'aborted' });
  });

  it('leaves another pending ask in place and stays answerable', async () => {
    const st = entry();
    const other = { kind: 'permission', id: 'perm:1', resolve: () => {} };
    st.pendingAsk = other;
    sessions.set('s1', st);
    const p = requestPrApproval({ sessionId: 's1', input });
    expect(st.pendingAsk).toBe(other);
    expect(prApprovalForSession('s1')).toMatchObject({ repo: 'qjoly/hooked' });
    answerPrApproval(listPrApprovals()[0].id, { decision: 'open' });
    await expect(p).resolves.toMatchObject({ decision: 'open', title: 'Add x', body: 'Adds x.' });
    expect(st.pendingAsk).toBe(other);
  });

  it('aborts when the tool call goes away', async () => {
    const ac = new AbortController();
    const p = requestPrApproval({ input, signal: ac.signal });
    expect(listPrApprovals()).toHaveLength(1);
    ac.abort();
    await expect(p).resolves.toMatchObject({ decision: 'aborted' });
    expect(listPrApprovals()).toEqual([]);
  });

  it('tells listeners when an approval opens and closes', async () => {
    const seen = [];
    const off = onPrApprovalChange((a, closed) => seen.push([a.title, closed]));
    const p = requestPrApproval({ input });
    answerPrApproval(listPrApprovals()[0].id, { decision: 'denied' });
    await p;
    off();
    expect(seen).toEqual([['Add x', false], ['Add x', true]]);
  });
});

describe('answerPrApproval', () => {
  it('rejects an unknown id and an unknown decision', async () => {
    expect(answerPrApproval('nope', { decision: 'open' })).toMatchObject({ code: 404 });
    const p = requestPrApproval({ input });
    expect(answerPrApproval(listPrApprovals()[0].id, { decision: 'merge' })).toMatchObject({ code: 400 });
    answerPrApproval(listPrApprovals()[0].id, { decision: 'denied' });
    await p;
  });
});

describe('sanitizePrRequest', () => {
  it('drops values that are not a repo, a ref or an absolute path', () => {
    expect(sanitizePrRequest({ repo: 'not a repo', head: 'a b', base: '$(rm)', workdir: 'rel/path', title: ' T ' }))
      .toMatchObject({ repo: '', head: '', base: '', workdir: '', title: 'T' });
  });
});

describe('prDecisionText', () => {
  it('gives the agent the command and the final title and body', () => {
    const t = prDecisionText({ decision: 'draft', title: 'T', body: 'B', note: 'mention the ticket' });
    expect(t).toContain('gh pr create --draft');
    expect(t).toContain('Title: T');
    expect(t).toContain('B');
    expect(t).toContain('mention the ticket');
  });
  it('says to open nothing on deny and abort', () => {
    expect(prDecisionText({ decision: 'denied', title: 'T', body: '' })).toContain('Do not open it');
    expect(prDecisionText({ decision: 'aborted', title: 'T', body: '' })).toContain('Do not open');
  });
});
