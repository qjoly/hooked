/*
 * The Claude path driven through agent.js's public controls, on a registry entry built by hand with
 * a fake SDK Query: what reaches the SDK (canUseTool results, input messages, control requests) is
 * pinned here, so moving that path behind the engine's driver cannot change it.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Launch records go to a throwaway data folder, not the fixtures.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-claude-driver-'));
process.env.HOOKED_DATA_DIR = TMP;
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
globalThis[Symbol.for('hooked.agent.loginEnv')] = Promise.resolve({ PATH: process.env.PATH });

const live = () => globalThis[Symbol.for('hooked.agent.registry')];
const ID = 'claude-driver-test';
const call = (fn, ...args) => new Promise((resolve) => fn(...args, (err, info) => resolve({ err, info })));
const tick = () => new Promise((r) => setTimeout(r, 0));

let agent, events;
beforeAll(async () => {
  agent = await import('../server/agent.js');
  events = await import('../server/extensionEvents.js');
});
afterEach(() => live().delete(ID));

// A fake SDK Query: records the control requests it gets.
function fakeQuery(over = {}) {
  const calls = [];
  const q = {
    calls,
    interrupt: () => { calls.push(['interrupt']); return Promise.resolve({ receipt: 'r1' }); },
    setPermissionMode: (m) => { calls.push(['setPermissionMode', m]); return Promise.resolve(); },
    setModel: (m) => { calls.push(['setModel', m]); return Promise.resolve(); },
    applyFlagSettings: (s) => { calls.push(['applyFlagSettings', s]); return Promise.resolve(); },
    ...over,
  };
  return q;
}

function session(extra = {}) {
  const st = {
    id: ID, provider: 'claude', engine: 'claude', launchKey: 'launch:claude-test', cwd: os.tmpdir(),
    input: { pushed: [], closed: false, push(m) { if (this.closed) return false; this.pushed.push(m); return true; }, close() { this.closed = true; } },
    q: fakeQuery(), abort: new AbortController(), sawMsg: true, watchdog: null, ended: false,
    busy: false, activity: null, sdkState: 'idle', pendingAsk: null, autoApprove: false, permissionMode: 'default',
    exitWaiters: [], exitSettled: false, readyWaiters: [],
    ...extra,
  };
  live().set(ID, st);
  return st;
}

const texts = (st) => st.input.pushed.map((m) => ({ text: m.message.content[0].text, ...(m.shouldQuery === false ? { shouldQuery: false } : {}) }));

describe('Claude path — answers reach the SDK in its own shape', () => {
  const questions = [
    { question: 'Colour?', header: 'C', multiSelect: false, options: [{ label: 'Red' }, { label: 'Blue' }] },
    { question: 'Sizes?', header: 'S', multiSelect: true, options: [{ label: 'S' }, { label: 'M' }] },
  ];

  it('an AskUserQuestion selection: updatedInput.answers, the note as a follow-up message', async () => {
    const st = session();
    const p = agent.handleToolPermission(st, 'AskUserQuestion', { questions, extra: 1 }, { toolUseID: 't1' });
    const { err, info } = await call(agent.answerPendingSelection, ID, [{ indices: [1] }, { multi: true, indices: [0, 1], other: 'XL' }], 'a note');
    expect(err).toBe(null);
    expect(info).toEqual({ sessionId: ID, answers: { 'Colour?': 'Blue', 'Sizes?': 'S, M, XL' } });
    expect(await p).toEqual({ behavior: 'allow', updatedInput: { questions, extra: 1, answers: { 'Colour?': 'Blue', 'Sizes?': 'S, M, XL' } } });
    expect(texts(st)).toEqual([{ text: 'a note' }]);
    expect(st.pendingAsk).toBe(null);
  });

  it('a free-text answer goes to the first question', async () => {
    const st = session();
    const p = agent.handleToolPermission(st, 'AskUserQuestion', { questions }, { toolUseID: 't2' });
    const { info } = await call(agent.answerQuestionFreeText, ID, 'Green, actually');
    expect(info).toEqual({ sessionId: ID, freeText: true });
    expect(await p).toEqual({ behavior: 'allow', updatedInput: { questions, answers: { 'Colour?': 'Green, actually' } } });
    expect(st.input.pushed).toEqual([]);
  });

  it('permissions: allow, allow always (the bridge\'s suggestions, else a session rule), deny', async () => {
    const suggestions = [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }], behavior: 'allow', destination: 'session' }];
    const cases = [
      [{ indices: [0] }, '', {}, { behavior: 'allow' }],
      [{ indices: [1] }, '', { suggestions }, { behavior: 'allow', updatedPermissions: suggestions }],
      [{ indices: [1] }, '', {}, { behavior: 'allow', updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' }] }],
      [{ indices: [2] }, 'not that', {}, { behavior: 'deny', message: 'not that' }],
      [{ indices: [2] }, '', {}, { behavior: 'deny', message: 'Denied from the hooked dashboard.' }],
    ];
    for (const [sel, note, ctx, expected] of cases) {
      const st = session();
      const p = agent.handleToolPermission(st, 'Bash', { command: 'ls' }, { toolUseID: 't3', ...ctx });
      const { err } = await call(agent.answerPendingSelection, ID, [sel], note);
      expect(err).toBe(null);
      expect(await p).toEqual(expected);
    }
  });

  it('plans: approving pins the run mode through the Query, keeping sends the feedback as the refusal', async () => {
    let st = session();
    let p = agent.handleToolPermission(st, 'ExitPlanMode', { plan: '# Plan' }, { toolUseID: 't4' });
    let r = await call(agent.answerPlan, ID, 'approve-auto', '');
    expect(r.info).toEqual({ sessionId: ID, action: 'approve-auto', mode: 'auto' });
    expect(await p).toEqual({ behavior: 'allow' });
    await tick();
    expect(st.q.calls).toEqual([['setPermissionMode', 'auto']]);
    expect(st.permissionMode).toBe('auto');

    st = session();
    p = agent.handleToolPermission(st, 'ExitPlanMode', { plan: '# Plan' }, { toolUseID: 't5' });
    r = await call(agent.answerPlan, ID, 'keep-feedback', 'add tests');
    expect(r.info).toEqual({ sessionId: ID, action: 'keep-feedback' });
    expect(await p).toEqual({ behavior: 'deny', message: 'add tests' });

    st = session();
    p = agent.handleToolPermission(st, 'ExitPlanMode', { plan: '# Plan' }, { toolUseID: 't6' });
    await call(agent.answerPlan, ID, 'keep', '');
    expect(await p).toEqual({ behavior: 'deny', message: 'Keep planning: the plan was not approved yet.' });
    expect(st.q.calls).toEqual([]);
  });

  it('an interrupt releases the pending ask and returns the SDK\'s receipt', async () => {
    const st = session();
    const p = agent.handleToolPermission(st, 'Bash', {}, { toolUseID: 't7' });
    const { info } = await call(agent.interruptSession, ID);
    expect(await p).toEqual({ behavior: 'deny', message: 'Interrupted from the hooked dashboard.' });
    expect(info).toEqual({ sessionId: ID, receipt: { receipt: 'r1' } });
    expect(st.q.calls).toEqual([['interrupt']]);
    expect(st.busy).toBe(false);
  });
});

describe('Claude path — messages and controls', () => {
  it('sends each part of a reply as its own user message', async () => {
    const st = session();
    const { info } = await call(agent.deliverReply, ID, ['first', 'second']);
    expect(info).toEqual({ sessionId: ID, sent: 2 });
    expect(texts(st)).toEqual([{ text: 'first' }, { text: 'second' }]);
    expect(st.busy).toBe(true);
  });

  it('runs `!cmd` itself and keeps the output in context without a turn', async () => {
    const st = session();
    const chunks = [];
    const { err, info } = await new Promise((resolve) => agent.deliverReply(ID, '!printf hi', (e, i) => resolve({ err: e, info: i }), { onOutput: (t) => chunks.push(t) }));
    expect(err).toBe(null);
    expect(info.localCommand).toMatchObject({ command: 'printf hi', code: 0, output: 'hi', truncated: false });
    expect(chunks.join('')).toBe('hi');
    expect(texts(st)).toEqual([{ text: expect.stringContaining('$ printf hi\nhi'), shouldQuery: false }]);
    expect(st.busy).toBe(false);
  });

  it('switches mode and model through the Query', async () => {
    const st = session();
    expect((await call(agent.setMode, ID, 'plan')).info).toEqual({ sessionId: ID, mode: 'plan' });
    expect(st.permissionMode).toBe('plan');
    expect((await call(agent.setModelEffort, ID, { model: 'sonnet' })).info).toEqual({ sessionId: ID, model: 'sonnet', effort: null });
    expect(st.q.calls).toEqual([['setPermissionMode', 'plan'], ['setModel', 'sonnet']]);
    expect(st).toMatchObject({ model: 'sonnet', launchModel: 'sonnet', modelSwitch: null });
  });

  it('holds a model switch the PreModelSwitch hook denied', async () => {
    const impact = { fromModel: 'opus', toModel: 'sonnet', contextTokens: 300_000 };
    const st = session({ model: 'opus' });
    st.q = fakeQuery({ setModel: () => { st.modelSwitch.held = impact; return Promise.reject(new Error('denied by hook')); } });
    const { err, info } = await call(agent.setModelEffort, ID, { model: 'sonnet' });
    expect(err).toBe(null);
    expect(info).toEqual({ sessionId: ID, held: true, cacheImpact: impact });
    expect(st).toMatchObject({ model: 'opus', modelSwitch: null });
  });

  it('refuses a model the default profile does not take', async () => {
    session();
    const { err } = await call(agent.setModelEffort, ID, { model: 'gpt-5' });
    expect(err.code).toBe(400);
    expect(err.message).toBe('unknown model: gpt-5');
  });

  it('is not drivable before its Query exists', async () => {
    session({ q: undefined });
    expect((await call(agent.setMode, ID, 'plan')).err.message).toMatch(/no live agent session/);
  });

  it('auto-compacts through the input queue, until the compaction turn ends', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const st = session({ id: null, lastUsage: { contextTokens: 200_000 } });
    st.q = (async function* () {
      yield { type: 'system', subtype: 'hook_started', session_id: ID };
      await gate;
      yield { type: 'result', usage: null };
    })();
    const loop = agent.readLoop(st);
    await tick();
    expect(agent.startAutoCompact(st)).toBe(true);
    expect(texts(st)).toEqual([{ text: '/compact' }]);
    expect(st).toMatchObject({ busy: true, autoCompacting: true });
    release();
    await loop;
    await tick();
    expect(st).toMatchObject({ autoCompacting: false, dropNextSuggestion: true });
  });

  it('a kill leaves the end of the session to its stream loop', async () => {
    const ended = [];
    events.subscribeExtension('claude-driver-probe', { 'session:end': (e) => ended.push(e) });
    const st = session();
    const { info } = await call(agent.killSession, ID);
    events.unsubscribeExtension('claude-driver-probe');
    expect(info).toEqual({ sessionId: ID });
    expect(st).toMatchObject({ ended: true });
    expect(st.input.closed).toBe(true);
    expect(st.abort.signal.aborted).toBe(true);
    expect(ended).toEqual([]);
  });

  it('takes the model the CLI reports after a local command (a /model typed in the session)', async () => {
    const st = session({ id: null, model: 'claude-sonnet-5-5', launchModel: 'claude-sonnet-5-5' });
    let release;
    const gate = new Promise((r) => { release = r; });
    st.q = Object.assign((async function* () {
      yield { type: 'system', subtype: 'hook_started', session_id: ID };
      yield { type: 'system', subtype: 'local_command_output', content: 'Set model to claude-opus-5-5', session_id: ID };
      await gate;
    })(), { getContextUsage: () => Promise.resolve({ model: 'claude-opus-5-5' }) });
    const loop = agent.readLoop(st);
    await tick();
    await tick();
    expect(st).toMatchObject({ model: 'claude-opus-5-5', launchModel: 'claude-opus-5-5' });
    const records = fs.readFileSync(path.join(TMP, 'session-launch.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(records.at(-1)).toMatchObject({ session_id: ID, model: 'claude-opus-5-5' });
    release();
    await loop;
  });

  it('has a side fork once its launch is recorded', () => {
    expect(agent.canSideFork(session())).toBe(false);
    expect(agent.canSideFork(session({ sdkLaunch: { env: {}, mcp: {} } }))).toBe(true);
  });
});
