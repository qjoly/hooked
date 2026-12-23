import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  useBentoContext, addAgent, readAgents, readRuns, startSession, onTurnEnd, onSessionEnd, tick, announce, listen,
  readIssue, writeComment, machines, machineFor,
} from '../server/bento.js';
import { stateOf, usageSince, turnSteps, branchFor, endOf, fits, agentIdentity, runnerName } from '../lib/protocol.js';
import { listView, startView } from '../lib/view.js';

const WS = 'ws-1';
const ISSUE = { id: 'i1', identifier: 'ENG-1', title: 'Fix the login', description: 'It fails on Sundays.' };
const PENDING = { id: 's1', status: 'pending', runs_on: [], issue: 'i1' };
// A permission card as hooked shows it (server/agent.js permissionQuestion).
const PERMISSION = {
  kind: 'permission', id: 'ask-1', toolName: 'Bash',
  questions: [{ question: 'Claude wants to use Bash — allow?', options: [{ label: 'Allow once' }, { label: 'Allow always' }, { label: 'Deny' }] }],
};

// A Bento that answers the runner protocol, and keeps every call. `state.answer` is a person's answer
// from the issue page: every call on the session carries it, until a PATCH with a status takes it up.
// It also plays hooked's own /api/reply and /api/plan: they answer the card of `live`.
function fakeBento(live) {
  const calls = [];
  const state = { status: 'running', claims: 0, holder: null, claim: { session: { ...PENDING, status: 'running' }, issue: ISSUE, settings: {}, lease_seconds: 60 } };
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method || 'GET', path: u.pathname, claim: u.searchParams.get('claim'), body, auth: init.headers?.authorization });
    const reply = (data, status = 200) => new Response(data === null ? null : JSON.stringify(data), { status });
    // A call on a claimed session needs the claim holding it: none is a 400, another one a 409.
    if (/\/agent-sessions\/s1(\/(heartbeat|steps|finish))?$/.test(u.pathname)) {
      const claim = u.searchParams.get('claim');
      if (!claim) return reply({ message: 'Send the claim' }, 400);
      if (claim !== state.holder) return reply({ message: 'This session is not running' }, 409);
    }
    if (u.pathname.startsWith('/n/')) return reply({ ok: true, sessionId: 'remote-sid' });
    if (u.pathname === '/api/reply' || u.pathname === '/api/plan') {
      const s = live().get(body.id);
      if (!s || (!s.ask && !body.text)) return reply({ error: 'nothing awaiting an answer for this session' }, 400);
      Object.assign(s, { ask: null, busy: true });
      return reply({ ok: true });
    }
    if (u.pathname === '/api/v1/me') return reply({ name: 'Reviewer', workspaces: [{ id: WS, name: 'Acme' }], current_workspace: WS });
    if (u.pathname.endsWith('/runners/presence')) return reply(null, 204);
    if (u.pathname.endsWith('/claim')) {
      state.holder = `claim-${++state.claims}`;
      return reply({ ...state.claim, claim: state.holder });
    }
    if (u.pathname.endsWith('/agent-sessions')) return reply([{ session: PENDING, issue: ISSUE }]);
    if (/\/issues\/ENG-1$/.test(u.pathname)) return reply(ISSUE);
    if (u.pathname.endsWith('/comments')) return reply({ id: 'c1', body: body.body });
    if (state.refuse) return reply({ detail: 'This session is not running' }, state.refuse);
    const answer = state.answer || null;
    if (init.method === 'PATCH' && body.status) state.answer = null;
    return reply({ status: state.status, lease_seconds: 60, answer });
  };
  return { calls, state, fetch, last: (re) => [...calls].reverse().find((c) => re.test(c.path)) };
}

function fakeCtx(over = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-bento-test-'));
  const live = new Map();
  const ctx = {
    dataDir, port: 4123, live, launches: [], killed: [], service: true,
    settings: () => ({ 'bento.url': 'https://bento.example/' }),
    listSessionSources: () => [{ id: 'gpu-box', label: 'GPU box', status: 'online' }, { id: 'off', label: 'Off', status: 'offline' }],
    internalToken: () => 'hki_internal',
    isValidModelArg: () => true,
    err400: (m) => Object.assign(new Error(m), { code: 400 }),
    log: () => {},
    launchSession(opts, cb) {
      ctx.launches.push(opts);
      if (ctx.launchError) return cb(ctx.launchError(opts));
      live.set('sid-1', { busy: true, ask: null, prose: null });
      cb(null, { sessionId: 'sid-1' });
    },
    killSession: (id, cb) => { ctx.killed.push(id); live.delete(id); cb(); },
    agentAlive: (id) => live.has(id),
    agentBusy: (id) => live.get(id)?.busy ?? null,
    agentPendingAsk: (id) => live.get(id)?.ask ?? null,
    agentLastProse: (id) => live.get(id)?.prose ?? null,
    findSessionAny: () => ctx.summary || null,
    parseItemUrl: (u) => (/\/pull\/\d+$/.test(u) ? { kind: 'pr' } : { kind: 'issue' }),
    sessionIdForLaunchKey: (k) => (k === 'lk-1' ? 'sid-1' : null),
    ...over,
  };
  return ctx;
}

let ctx;
let bento;
beforeEach(async () => {
  ctx = fakeCtx();
  bento = fakeBento(() => ctx.live);
  useBentoContext(ctx, { fetch: bento.fetch });
  await addAgent({ key: 'bento_key', machine: 'local', project: '/repo' });
});

describe('the protocol pieces', () => {
  it('reads where a session is', () => {
    expect(stateOf({ busy: true, ask: null })).toEqual({ status: 'running' });
    expect(stateOf({ busy: false, ask: null })).toMatchObject({ status: 'waiting', waiting_for: 'A reply in hooked' });
    expect(stateOf({ busy: false, ask: null }).choices).toBeUndefined();
    expect(stateOf({ busy: true, ask: { kind: 'plan' } })).toMatchObject({ status: 'waiting', waiting_for: 'A plan to approve', choices: ['Approve', 'Keep planning'] });
    expect(stateOf({ ask: PERMISSION }).choices).toEqual(['Allow once', 'Allow always', 'Deny']);
    expect(stateOf({ ask: { kind: 'pr', id: 'pr-1' } })).toMatchObject({ waiting_for: 'A pull request to approve', choices: ['Open', 'Draft', 'Deny'] });
    expect(stateOf({ ask: { kind: 'question', questions: [{ question: 'Which?', options: [{ label: 'a'.repeat(300) }] }] } }).choices[0]).toHaveLength(66);
    expect(stateOf({ ask: { kind: 'question', questions: [{ question: 'Which?', multiSelect: true, options: [{ label: 'A' }] }] } }).choices).toBeUndefined();
    expect(stateOf({ ask: { kind: 'question', questions: [{ question: 'Which DB?' }] } }).waiting_for).toBe('Which DB?');
    expect(stateOf({ ask: { kind: 'permission', toolName: 'Bash' } }).waiting_for).toBe('Permission to use Bash');
  });

  it('counts what was used since the last report, within Bento\'s u32', () => {
    expect(usageSince({ input: 150, output: 30, cost: 0.0125 }, { input: 100, output: 10, cost: 0.01 }))
      .toEqual({ input_tokens: 50, output_tokens: 20, cost_micros: 2500 });
    expect(usageSince({ input: 1e12, output: -1, cost: 0 }).input_tokens).toBe(0xffffffff);
    expect(usageSince({ input: 0, output: -1, cost: 0 }).output_tokens).toBe(0);
  });

  it('keeps a step within Bento\'s 16 KiB, in bytes', () => {
    const [step] = turnSteps({ text: 'é'.repeat(20000), toolIters: 3, at: new Date(0) });
    expect(step.kind).toBe('turn');
    expect(Buffer.byteLength(step.text)).toBeLessThanOrEqual(16 * 1024);
    expect(step.text.endsWith('(3 tool calls)')).toBe(true);
    expect(turnSteps({ text: '', toolIters: 0 })[0].text).toBe('A turn ended');
  });

  it('names the branch after the issue, and the runner as Bento accepts it', () => {
    expect(branchFor('ENG-12')).toBe('bento/eng-12');
    expect(branchFor('ENG-12', 'ab12')).toBe('bento/eng-12-ab12');
    expect(runnerName('My Laptop')).toBe('my-laptop');
    expect(runnerName('')).toBe('hooked');
  });

  it('ends with the pull request the session linked, failed on an error', () => {
    const parse = (u) => (u.includes('/pull/') ? { kind: 'pr' } : { kind: 'issue' });
    const end = endOf({ reason: 'ended', summary: 'Done', branch: 'bento/eng-1', prLinks: ['https://g/x/issues/1', 'https://g/x/pull/2'], parse });
    expect(end).toEqual({ status: 'succeeded', summary: 'Done', branch: 'bento/eng-1', pull_request: 'https://g/x/pull/2' });
    expect(endOf({ reason: 'error', parse }).status).toBe('failed');
  });

  it('matches runs_on against a runner\'s name and labels', () => {
    expect(fits({ runs_on: [] }, { name: 'a', labels: [] })).toBe(true);
    expect(fits({ runs_on: ['gpu-box'] }, { name: 'gpu-box', labels: ['hooked'] })).toBe(true);
    expect(fits({ runs_on: ['hooked', 'gpu'] }, { name: 'x', labels: ['hooked'] })).toBe(false);
  });

  it('finds the workspace of a key', () => {
    expect(agentIdentity({ name: 'R', workspaces: [{ id: 'a' }, { id: 'b', name: 'B' }], current_workspace: 'b' })).toMatchObject({ workspace: 'b', workspaceName: 'B' });
    expect(() => agentIdentity({ workspaces: [] })).toThrow(/no workspace/);
  });
});

describe('agents and machines', () => {
  it('adds an agent by its key, kept out of the settings in a private file', () => {
    const [a] = readAgents();
    expect(a).toMatchObject({ name: 'Reviewer', workspace: WS, workspaceName: 'Acme', key: 'bento_key', machine: 'local', project: '/repo' });
    expect(bento.calls[0]).toMatchObject({ path: '/api/v1/me', auth: 'Bearer bento_key' });
    expect(fs.statSync(path.join(ctx.dataDir, 'agents.json')).mode & 0o777).toBe(0o600);
  });

  it('lists this machine and the hub\'s, each under its own runner name', () => {
    const list = machines();
    expect(list.map((m) => [m.id, m.runner.name, m.online])).toEqual([['local', runnerName(os.hostname()), true], ['gpu-box', 'gpu-box', true], ['off', 'off', false]]);
    const agent = readAgents()[0];
    expect(machineFor({ runs_on: ['gpu-box'] }, agent, list).id).toBe('gpu-box');
    expect(machineFor({ runs_on: [] }, { ...agent, machine: 'off' }, list).id).toBe('local');
    expect(machineFor({ runs_on: [] }, { ...agent, machine: 'gpu-box' }, list).id).toBe('gpu-box');
    expect(machineFor({ runs_on: ['nowhere'] }, agent, list)).toBeNull();
  });

  it('shows every online machine in Bento, claiming no session', async () => {
    await announce();
    expect(bento.calls.some((c) => c.path.endsWith('/claim'))).toBe(false);
    const seen = bento.calls.filter((c) => c.path === `/api/v1/workspaces/${WS}/runners/presence`);
    expect(seen.map((c) => [c.method, c.body])).toEqual([
      ['POST', { name: runnerName(os.hostname()), labels: ['hooked'] }], ['POST', { name: 'gpu-box', labels: ['hooked'] }],
    ]);
  });
});

describe('a Bento session in hooked', () => {
  const agentId = () => readAgents()[0].id;
  const start = (extra = {}) => startSession({ agentId: agentId(), session: 's1', ...extra }, 'http://hooked.local:4123');

  it('Start claims the session picked, launches it on the issue in a worktree named after it, and links it', async () => {
    const { sessionId } = await start();
    expect(sessionId).toBe('sid-1');
    expect(bento.last(/claim$/).body).toMatchObject({ name: runnerName(os.hostname()), labels: ['hooked'], session: 's1', wait: 0 });
    expect(ctx.launches[0]).toMatchObject({ cwd: '/repo', worktree: { branch: 'bento/eng-1' } });
    expect(ctx.launches[0].prompt).toMatch(/^ENG-1: Fix the login\n\nIt fails on Sundays\./);
    expect(bento.last(/agent-sessions\/s1$/)).toMatchObject({
      method: 'PATCH', body: { status: 'running', external_url: 'http://hooked.local:4123/session/sid-1' },
    });
    expect(readRuns()['sid-1']).toMatchObject({ session: 's1', issue: 'ENG-1', branch: 'bento/eng-1', workspace: WS });
  });

  it('takes another branch when the issue already has one', async () => {
    ctx.launchError = (o) => (o.worktree.branch === 'bento/eng-1' ? new Error("branch 'bento/eng-1' already exists") : null);
    const launch = ctx.launchSession;
    ctx.launchSession = (o, cb) => (ctx.launchError(o) ? launch(o, cb) : (ctx.launchError = null, launch(o, cb)));
    await start();
    expect(ctx.launches.map((l) => l.worktree.branch)).toEqual(['bento/eng-1', 'bento/eng-1-s1']);
  });

  it('fails the session in Bento when hooked cannot start it', async () => {
    ctx.launchError = () => new Error('not a git repository: /repo');
    await expect(start()).rejects.toThrow(/not a git repository/);
    expect(bento.last(/finish$/).body).toMatchObject({ status: 'failed', summary: expect.stringMatching(/not a git repository/) });
    expect(readRuns()).toEqual({});
  });

  it('hands a session for another machine to it, through the hub', async () => {
    const { sessionId, machine } = await start({ machine: 'gpu-box' });
    expect([sessionId, machine.id]).toEqual(['remote-sid', 'gpu-box']);
    expect(bento.last(/claim$/).body.name).toBe('gpu-box');
    const handover = bento.last(/^\/n\//);
    expect(handover).toMatchObject({ method: 'POST', path: '/n/gpu-box/api/bento/run', auth: 'Bearer hki_internal' });
    expect(handover.body).toMatchObject({ key: 'bento_key', workspace: WS, project: '/repo', externalBase: 'http://hooked.local:4123', url: 'https://bento.example' });
    expect(ctx.launches).toEqual([]);
  });

  it('refuses an offline machine before claiming', async () => {
    await expect(start({ machine: 'off' })).rejects.toThrow(/offline/);
    expect(bento.calls.some((c) => c.path.endsWith('/claim'))).toBe(false);
  });

  it('reports a turn as a step with what it used, then that it waits on a person', async () => {
    await start();
    Object.assign(ctx.live.get('sid-1'), { busy: false, prose: 'I fixed it.' });
    ctx.summary = { usage: { input: 10, cacheRead: 90, output: 5 }, cost: 0.002 };
    await onTurnEnd({ sessionId: 'sid-1', toolIters: 2 });
    const steps = bento.last(/steps$/).body;
    expect(steps.steps[0]).toMatchObject({ kind: 'turn', text: 'I fixed it. (2 tool calls)' });
    expect(steps.usage).toEqual({ input_tokens: 100, output_tokens: 5, cost_micros: 2000 });
    expect(bento.last(/agent-sessions\/s1$/).body).toEqual({ status: 'waiting', waiting_for: 'A reply in hooked' });
    ctx.summary = { usage: { input: 20, cacheRead: 90, output: 5 }, cost: 0.003 };
    await onTurnEnd({ sessionId: 'sid-1', toolIters: 0 });
    expect(bento.last(/steps$/).body.usage).toEqual({ input_tokens: 10, output_tokens: 0, cost_micros: 1000 });
    await onTurnEnd({ sessionId: 'sid-1', compact: true });
    expect(bento.calls.filter((c) => c.path.endsWith('/steps'))).toHaveLength(2);
  });

  it('holds the run while nothing moves, and says when it does', async () => {
    await start();
    await tick();
    expect(bento.calls.at(-1)).toMatchObject({ method: 'POST', path: expect.stringMatching(/s1\/heartbeat$/) });
    ctx.live.get('sid-1').ask = { kind: 'plan' };
    await tick();
    expect(bento.calls.at(-1)).toMatchObject({ method: 'PATCH', body: { status: 'waiting', waiting_for: 'A plan to approve' } });
  });

  it('asks Bento often while it waits, with the card\'s choices, and only then', async () => {
    await start();
    await tick();
    await listen();
    expect(bento.calls.filter((c) => c.path.endsWith('/heartbeat'))).toHaveLength(1);
    ctx.live.get('sid-1').ask = PERMISSION;
    await tick();
    expect(bento.last(/agent-sessions\/s1$/).body).toEqual({ status: 'waiting', waiting_for: 'Permission to use Bash', choices: ['Allow once', 'Allow always', 'Deny'] });
    await listen();
    expect(bento.calls.at(-1).path).toMatch(/s1\/heartbeat$/);
  });

  const hookedCalls = () => bento.calls.filter((c) => /^\/api\/(reply|plan)$/.test(c.path));
  const waitOn = async (ask) => {
    await start();
    Object.assign(ctx.live.get('sid-1'), { busy: false, ask });
    await tick();
  };

  it('hands an answer to a permission card from Bento to hooked\'s card, then takes it up', async () => {
    await waitOn(PERMISSION);
    bento.state.answer = 'Allow always';
    await listen();
    expect(hookedCalls()).toEqual([expect.objectContaining({
      method: 'POST', path: '/api/reply', auth: 'Bearer hki_internal', body: { id: 'sid-1', selections: [{ multi: false, indices: [1] }] },
    })]);
    expect(ctx.live.get('sid-1').ask).toBeNull();
    expect(bento.calls.at(-1)).toMatchObject({ method: 'PATCH', body: { status: 'running' } });
    expect(bento.state.answer).toBeNull();
    await listen();
    expect(hookedCalls()).toHaveLength(1);
  });

  it('hands a free-text answer to a waiting reply as the next message', async () => {
    await waitOn(null);
    expect(bento.last(/agent-sessions\/s1$/).body.choices).toBeUndefined();
    bento.state.answer = 'Use Postgres, please.';
    await listen();
    expect(hookedCalls().map((c) => c.body)).toEqual([{ id: 'sid-1', text: 'Use Postgres, please.' }]);
    expect(bento.calls.at(-1)).toMatchObject({ method: 'PATCH', body: { status: 'running' } });
  });

  it('approves a plan, and keeps planning, as the card\'s buttons would', async () => {
    await waitOn({ kind: 'plan', id: 'plan-1' });
    bento.state.answer = 'Keep planning';
    await listen();
    expect(hookedCalls().map((c) => [c.path, c.body])).toEqual([['/api/plan', { id: 'sid-1', action: 'keep' }]]);
  });

  it('drops an answer for a card answered in hooked first, and still takes it up', async () => {
    await waitOn(PERMISSION);
    Object.assign(ctx.live.get('sid-1'), { ask: { ...PERMISSION, id: 'ask-2', toolName: 'Edit' } });
    bento.state.answer = 'Deny';
    await listen();
    expect(hookedCalls()).toEqual([]);
    expect(bento.calls.at(-1)).toMatchObject({ method: 'PATCH', body: { status: 'waiting', waiting_for: 'Permission to use Edit' } });
    expect(bento.state.answer).toBeNull();
  });

  it('drops an answer for a reply once the session works again', async () => {
    await waitOn(null);
    ctx.live.get('sid-1').busy = true;
    bento.state.answer = 'Too late';
    await listen();
    expect(hookedCalls()).toEqual([]);
    expect(bento.calls.at(-1)).toMatchObject({ method: 'PATCH', body: { status: 'running' } });
  });

  it('stops the session when Bento cancels it', async () => {
    await start();
    bento.state.status = 'canceled';
    await tick();
    expect(ctx.killed).toEqual(['sid-1']);
    expect(readRuns()).toEqual({});
  });

  it('sends its claim on every call on the session, and keeps it in the run', async () => {
    await start();
    ctx.live.get('sid-1').busy = false;
    await onTurnEnd({ sessionId: 'sid-1' });
    await tick();
    const onSession = bento.calls.filter((c) => /agent-sessions\/s1/.test(c.path));
    expect(onSession.map((c) => c.claim)).toEqual(onSession.map(() => 'claim-1'));
    expect(onSession.length).toBeGreaterThanOrEqual(3);
    expect(readRuns()['sid-1'].claim).toBe('claim-1');
  });

  it('hands the claim to the machine that runs the session', async () => {
    await start({ machine: 'gpu-box' });
    expect(bento.last(/^\/n\//).body.claimed.claim).toBe('claim-1');
  });

  it('sends nothing more once its lease was lost and another claim took the session', async () => {
    await start();
    bento.state.holder = 'claim-of-another-runner';
    await tick();
    expect(bento.calls.at(-1)).toMatchObject({ path: expect.stringMatching(/heartbeat$/), claim: 'claim-1' });
    expect(readRuns()).toEqual({});
    const sent = bento.calls.length;
    ctx.live.get('sid-1').busy = false;
    await onTurnEnd({ sessionId: 'sid-1' });
    await tick();
    ctx.live.delete('sid-1');
    await tick();
    expect(bento.calls.length).toBe(sent);
    expect(ctx.killed).toEqual([]);
  });

  it('stops reporting, but leaves the session, once Bento says it no longer runs', async () => {
    await start();
    bento.state.refuse = 409;
    await tick();
    expect(readRuns()).toEqual({});
    expect(ctx.killed).toEqual([]);
  });

  it('finishes the run once its session is gone, with its branch and pull request', async () => {
    await start();
    onSessionEnd({ sessionId: 'sid-1', reason: 'ended' });
    expect(bento.calls.some((c) => c.path.endsWith('/finish')), 'a restart ends sessions too: wait for the tick').toBe(false);
    ctx.live.delete('sid-1');
    ctx.summary = { lastReply: 'Opened the PR.', usage: { input: 7, output: 3 }, cost: 0.001, prLinks: ['https://github.com/a/b/pull/9'] };
    await tick();
    expect(bento.last(/finish$/).body).toEqual({
      status: 'succeeded', summary: 'Opened the PR.', branch: 'bento/eng-1', pull_request: 'https://github.com/a/b/pull/9',
      usage: { input_tokens: 7, output_tokens: 3, cost_micros: 1000 },
    });
    expect(readRuns()).toEqual({});
  });

  it('leaves a run whose session another process drives to that one', async () => {
    await start();
    ctx.live.delete('sid-1');
    ctx.service = false;
    await tick();
    expect(bento.calls.some((c) => /finish|heartbeat/.test(c.path))).toBe(false);
    expect(readRuns()['sid-1']).toBeTruthy();
  });

  it('lets the session read its issue and comment on it, as the agent', async () => {
    await start();
    expect(await readIssue('lk-1')).toMatchObject({ identifier: 'ENG-1' });
    await writeComment('lk-1', 'Working on it.');
    expect(bento.last(/comments$/)).toMatchObject({ path: `/api/v1/workspaces/${WS}/issues/ENG-1/comments`, body: { body: 'Working on it.' }, auth: 'Bearer bento_key' });
    await expect(readIssue('other')).rejects.toThrow(/does not run a Bento issue/);
    await expect(writeComment('lk-1', ' ')).rejects.toThrow(/body/);
  });
});

describe('the page', () => {
  const agent = { id: 'a1', name: 'Reviewer', workspaceName: 'Acme', machine: 'local', project: '/repo' };
  const list = [
    { id: 'local', label: 'This machine', runner: { name: 'laptop', labels: ['hooked'] }, online: true },
    { id: 'gpu-box', label: 'GPU box', runner: { name: 'gpu-box', labels: ['hooked'] }, online: true },
  ];

  it('offers Start on a pending session, Open on a running one', () => {
    const running = { session: { id: 's2', status: 'running', runner: 'laptop', external_url: 'http://h/session/x', runs_on: [] }, issue: { identifier: 'ENG-2', title: 'B' } };
    const v = listView({ url: 'https://b', agents: [{ agent, sessions: [{ session: PENDING, issue: ISSUE }, running] }], machines: list });
    const items = v.children.find((c) => c.type === 'list').items;
    expect(items[0].actions[0]).toMatchObject({ label: 'Start', action: { view: 'start/a1/s1' } });
    expect(items[1].actions[0]).toMatchObject({ label: 'Open', action: { open: { url: 'http://h/session/x' } } });
  });

  it('offers only the machines a session may run on', () => {
    const v = startView({ agent, item: { session: { ...PENDING, runs_on: ['gpu-box'] }, issue: ISSUE }, machines: list, machine: list[1] });
    const form = v.children.find((c) => c.type === 'form');
    expect(form.fields[0]).toMatchObject({ value: 'gpu-box', options: [{ value: 'gpu-box', label: 'GPU box' }] });
    expect(form.submit.action.body).toEqual({ op: 'start', agent: 'a1', session: 's1' });
  });
});
