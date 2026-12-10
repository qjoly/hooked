/*
 * `acp` engine (server/engines/acp.js) end to end against a fake ACP agent
 * (test/fixtures/acp/fake-agent.cjs): launch with model / effort / mode, the permission card,
 * the journal hooked keeps (conversation, todos, trace, title), cancel, kill and resume through
 * session/load (whose replay must not be journaled twice), questions as form elicitations, usage as
 * running totals, the turn-end text, the loop guard, follow-ups and compaction. No network, no real
 * agent.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-acp-'));
process.env.HOOKED_AGENT_SESSIONS_DIR = path.join(TMP, 'journals');
const AGENT = path.join(import.meta.dirname, 'fixtures', 'acp', 'fake-agent.cjs');
const LOG = path.join(TMP, 'agent.log');
const followups = vi.hoisted(() => []);
vi.mock('../server/followup.js', () => ({
  followupsOn: () => true,
  suggestFollowup: async (st, opts) => { followups.push({ user: st._followupUser, reply: st._followupReply, opts }); return null; },
}));
const CWD = path.join(TMP, 'project');
fs.mkdirSync(CWD, { recursive: true });

let acpEngine, elicitationContent, journal;
beforeAll(async () => {
  ({ acpEngine, elicitationContent } = await import('../server/engines/acp.js'));
  journal = await import('../server/engines/journal.js');
});
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

const PROVIDER = {
  id: 'fake', engine: 'acp', label: 'Fake agent', command: process.execPath, args: [AGENT],
  env: { FAKE_ACP_LOG: LOG },
};

function newSt() {
  return {
    id: null, provider: 'fake', engine: 'acp', providerConfig: PROVIDER, cwd: CWD,
    autoApprove: false, busy: false, sdkState: 'idle', pendingAsk: null, stream: null, permissionMode: 'default',
  };
}

function start(st, opts = {}) {
  return new Promise((resolve, reject) => {
    acpEngine.driver.start(st, { env: process.env, ...opts }, {
      setLive() {}, persistLaunch() {}, emit() {},
      done: (s) => resolve(s || st),
      failStartup: () => reject(new Error(st.error || 'start failed')),
      hookedMcp: () => ({ command: 'node', args: ['/x/mcp/server.cjs'], env: { HOOKED_PORT: '4123', HOOKED_LAUNCH_KEY: 'launch:test' } }),
    });
  });
}

async function until(fn, ms = 10_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('condition not reached in time');
}

const received = () => fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.dir === 'in');

describe('acp engine', () => {
  let st;
  let sessionId;

  it('starts a session, applies model / effort / mode and hands hooked\'s MCP server over', async () => {
    st = newSt();
    await start(st, { prompt: 'do it', model: 'smart', effort: 'high', permissionMode: 'bypassPermissions' });
    sessionId = st.id;
    expect(sessionId).toMatch(/^acp-sess-/);
    const msgs = received();
    const init = msgs.find((m) => m.method === 'initialize');
    expect(init.params.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } });
    const neu = msgs.find((m) => m.method === 'session/new');
    expect(neu.params.cwd).toBe(CWD);
    expect(neu.params.mcpServers).toEqual([{
      name: 'hooked', command: 'node', args: ['/x/mcp/server.cjs'],
      env: [{ name: 'HOOKED_PORT', value: '4123' }, { name: 'HOOKED_LAUNCH_KEY', value: 'launch:test' }],
    }]);
    const sets = msgs.filter((m) => m.method === 'session/set_config_option').map((m) => [m.params.configId, m.params.value]);
    expect(sets).toEqual([['model', 'smart'], ['thought', 'high']]);
    // hooked's bypassPermissions → the agent mode named "Bypass permissions"
    expect(msgs.find((m) => m.method === 'session/set_mode').params.modeId).toBe('yolo');
    expect(st.model).toBe('smart');
    expect(st.permissionMode).toBe('bypassPermissions');
  });

  it('surfaces the permission request as the 3-option card and answers with the agent\'s option id', async () => {
    await until(() => st.pendingAsk && st.pendingAsk.kind === 'permission');
    expect(st.pendingAsk.toolName).toBe('Write foo.txt');
    expect(st.sdkState).toBe('requires_action');
    st.pendingAsk.resolve({ behavior: 'allow', allowAlways: true });
    await until(() => !st.acpTurn && !st.busy);
    const answered = fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.note === 'permission');
    expect(answered.answer).toEqual({ outcome: { outcome: 'selected', optionId: 'ok-always' } });
    expect(st.liveCommands.map((c) => c.name)).toEqual(['review', 'compact']);
  });

  it('journals the turn: conversation, todos, trace and the agent\'s title', () => {
    const [s] = journal.scanJournal(['fake']);
    expect(s.id).toBe(sessionId);
    expect(s.provider).toBe('fake');
    expect(s.project).toBe(CWD);
    expect(s.title).toBe('Fake session title');
    expect(s.userPrompts).toBe(1);
    expect(s.model).toBe('smart');
    const conv = journal.journalConversation(s.file);
    expect(conv.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(conv[0].text).toBe('do it');
    const a = conv[1];
    // Prose is split around the tool call, in wire order (like the pi and Claude views).
    expect(a.parts.map((x) => x.type)).toEqual(['thinking', 'text', 'tool', 'text']);
    expect(a.parts.filter((x) => x.type === 'text').map((x) => x.text)).toEqual(['Hello ', 'world']);
    expect(a.thinking).toBe('Let me think.');
    expect(a.tools).toHaveLength(1);
    // The agent's own tool name (_meta.tool_name), not the ACP kind.
    expect(a.tools[0]).toMatchObject({ id: 't1', name: 'write_file', detail: 'Write foo.txt', status: 'done' });
    expect(s.tools).toEqual({ write_file: 1 });
    expect(a.tools[0].diff).toBeTruthy();
    expect(journal.journalTodos(s.file).todos.map((t) => [t.content, t.status])).toEqual([['Write the file', 'in_progress'], ['Report', 'pending']]);
    const trace = journal.journalTrace(s.file);
    expect(trace.turns).toHaveLength(1);
    expect(trace.turns[0].spans.map((x) => x.id)).toEqual(['t1']);
    expect(journal.journalToolPaths(s.file)).toContain('/tmp/acp-fake/foo.txt');
  });

  it('learns the launch options from the live session', async () => {
    const o = await acpEngine.options(PROVIDER);
    expect(o.models.map((m) => m.name)).toEqual(['fast', 'smart']);
    expect(o.thinkingLevels).toEqual(['low', 'high']);
    const modes = Object.fromEntries(o.modes.map((m) => [m.id, m.label]));
    expect(modes.default).toBe('default (ask)');
    expect(modes.plan).toBe('plan (plan)');
    expect(modes.bypassPermissions).toBe('bypassPermissions (yolo)');
    expect(modes.auto).toBe('auto (smart-approve)');
    expect(modes.acceptEdits).toBeUndefined();
  });

  it('counts usage and cost as the running totals ACP reports, not as per-turn amounts', async () => {
    const turnEnds = [];
    st.onTurnEnd = () => turnEnds.push(st.lastProse);
    await acpEngine.driver.prompt(st, 'we are done');
    // The text of the turn reaches turn:end (session schedules look for LOOP_COMPLETE there).
    expect(turnEnds).toEqual(['All finished.\nLOOP_COMPLETE']);
    const [s] = journal.scanJournal(['fake']);
    // Two turns: totals 2000 / 200 tokens and $0.02, the last snapshot, not 1000+2000 / 0.01+0.02.
    expect(s.usage.input).toBe(2000);
    expect(s.usage.output).toBe(200);
    expect(s.usage.cacheRead).toBe(1000);
    expect(s.cost).toBeCloseTo(0.02, 10);
    const days = Object.values(s.byDay);
    expect(days.reduce((n, d) => n + d.cost, 0)).toBeCloseTo(0.02, 10);
    expect(days.reduce((n, d) => n + d.turns, 0)).toBe(2);
    // The gauge is the context in use (usage_update.used), not the session's token total.
    expect(s.lastUsage).toMatchObject({ contextTokens: 2002, contextWindow: 128000 });
    expect(acpEngine.context(s).size).toBe(2002);
    expect(st.lastUsage).toMatchObject({ contextTokens: 2002, contextWindow: 128000 });
    // A finished turn asks for a follow-up suggestion from the last exchange.
    expect(followups.at(-1)).toMatchObject({ user: 'we are done', reply: 'All finished.\nLOOP_COMPLETE', opts: { provider: null } });
  });

  it('feeds the loop guard with the outcome of each tool call', async () => {
    const seen = [];
    st.onToolResult = (r) => seen.push(r);
    await acpEngine.driver.prompt(st, 'this will fail');
    expect(seen).toEqual([{ name: 'bash', sig: expect.any(String), isError: true }]);
    st.onToolResult = null;
  });

  it('renders hooked\'s show_image under the agent\'s MCP tool name', async () => {
    await acpEngine.driver.prompt(st, 'show me');
    const [s] = journal.scanJournal(['fake']);
    const part = journal.journalConversation(s.file).at(-1).parts.find((x) => x.type === 'tool');
    expect(part.tool.name).toBe('mcp_hooked.show_image');
    expect(part.show).toMatchObject({ kind: 'image', path: path.join(CWD, 'shot.png'), compare: path.join(CWD, 'before.png') });
    expect(journal.journalToolPaths(s.file)).toEqual(expect.arrayContaining([path.join(CWD, 'shot.png'), path.join(CWD, 'before.png')]));
  });

  it('retries a turn that ended on a temporary API error, and shows the error as one line', async () => {
    process.env.HOOKED_ACP_RETRY_MS = '30';
    try {
      // Two Cloudflare 520s, then the agent answers: two retries, no third.
      await expect(acpEngine.driver.prompt(st, 'flaky2 go')).rejects.toThrow(/Status 520/);
      await until(() => received().filter((m) => m.method === 'session/prompt' && /Continue where you stopped/.test(m.params.prompt[0].text)).length === 2 && !st.acpTurn && !st.acpRetryTimer);
      const [s] = journal.scanJournal(['fake']);
      const lines = journal.journalConversation(s.file).flatMap((m) => m.role === 'user' ? ['You: ' + m.text] : m.parts.filter((p) => p.type === 'text').map((p) => p.text));
      const tail = lines.slice(lines.lastIndexOf('You: flaky2 go'));
      expect(tail).toEqual([
        'You: flaky2 go',
        '⚠ API error occurred: Status 520 Content-Type "text/html; charset=UTF-8". (example.com | 520: Web server is returning an unknown error)',
        '↻ Temporary API error. Retrying in 0 s (1 of 3).',
        '⚠ API error occurred: Status 520 Content-Type "text/html; charset=UTF-8". (example.com | 520: Web server is returning an unknown error)',
        '↻ Temporary API error. Retrying in 0 s (2 of 3).',
        'recovered',
      ]);
      expect(st.acpRetries).toBe(0);

      // Still failing after 3 retries: hooked gives up and says so.
      await expect(acpEngine.driver.prompt(st, 'flaky9 go')).rejects.toThrow(/Status 520/);
      await until(() => !st.acpRetryTimer && !st.acpTurn && st.acpRetries === 0 && journal.journalConversation(s.file).at(-1).text.includes('Still failing'));

      // A message from the user cancels a pending retry.
      delete process.env.HOOKED_ACP_RETRY_MS;
      await expect(acpEngine.driver.prompt(st, 'flaky1 go')).rejects.toThrow(/Status 520/);
      expect(st.acpRetryTimer).toBeTruthy();
      await acpEngine.driver.cancel(st);
      expect(st.acpRetryTimer).toBe(null);
    } finally {
      delete process.env.HOOKED_ACP_RETRY_MS;
    }
  });

  it('asks a form elicitation as a question card and answers every field', async () => {
    const p = acpEngine.driver.prompt(st, 'a question please');
    await until(() => st.pendingAsk && st.pendingAsk.kind === 'question');
    expect(st.pendingAsk.questions).toEqual([
      { key: 'q0', question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red' }, { label: 'Blue' }] },
      { key: 'q1', question: 'Which sizes?', header: 'Sizes', multiSelect: true, options: [{ label: 'S' }, { label: 'L' }] },
    ]);
    acpEngine.driver.answerQuestion(st, st.pendingAsk, { selections: [{ indices: [1] }, { indices: [] }] });
    await p;
    const answered = fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.note === 'elicitation');
    // Agents reject an empty field: a question left blank says so.
    expect(answered.at(-1).answer).toEqual({ action: 'accept', content: { q0: 'Blue', q1: ['(no answer)'] } });
  });

  it('fills every field of a form with a free-text answer', () => {
    const qs = [{ key: 'q0', multiSelect: false, options: [] }, { key: 'q1', multiSelect: true, options: [] }];
    expect(elicitationContent(qs, { freeTextAnswer: ' Green ' })).toEqual({ q0: 'Green', q1: ['Green'] });
    expect(elicitationContent(qs, { behavior: 'deny' })).toBe(null);
  });

  it('compacts through the agent\'s /compact command, as a turn that reports no text', async () => {
    const ends = [];
    st.onTurnEnd = () => ends.push({ noop: !!st.turnNoop });
    const before = followups.length;
    await acpEngine.driver.compact(st);
    expect(received().some((m) => m.method === 'session/prompt' && m.params.prompt[0].text === '/compact')).toBe(true);
    expect(ends).toEqual([{ noop: true }]);
    expect(followups.length).toBe(before);
    expect(st.busy).toBe(false);
    st.onTurnEnd = null;
    // No compact command advertised: nothing to do.
    expect(acpEngine.driver.compact({ ...st, liveCommands: [{ name: 'review' }] })).toBe(null);
  });

  it('cancels a running turn through the session/cancel notification', async () => {
    const p = acpEngine.driver.prompt(st, 'slow please');
    await until(() => st.acpTurn);
    await acpEngine.driver.cancel(st);
    const res = await p;
    expect(res.stopReason).toBe('cancelled');
    expect(st.busy).toBe(false);
    expect(received().some((m) => m.method === 'session/cancel' && m.id === undefined)).toBe(true);
  });

  it('resumes through session/load without journaling the replay twice', async () => {
    // kill resolves once the agent process has exited.
    await acpEngine.driver.kill(st);
    expect(st.ended).toBe(true);
    expect(st.acp.proc.exitCode !== null || st.acp.proc.signalCode !== null).toBe(true);
    const before = journal.journalConversation(journal.scanJournal(['fake'])[0].file).length;
    const st2 = newSt();
    await start(st2, { resumeId: sessionId });
    expect(st2.id).toBe(sessionId);
    expect(received().some((m) => m.method === 'session/load' && m.params.sessionId === sessionId)).toBe(true);
    const after = journal.journalConversation(journal.scanJournal(['fake'])[0].file).length;
    expect(after).toBe(before);
    // The mode comes from the agent's current one, and the replay leaves the session idle.
    expect(st2.permissionMode).toBe('bypassPermissions');
    expect(st2.busy).toBe(false);
    await acpEngine.driver.kill(st2);
  });

  it('archives and restores a journal through the trash rename', () => {
    const [s] = journal.scanJournal(['fake']);
    expect(acpEngine.setArchived(s, true)).toBe(true);
    expect(journal.scanJournal(['fake'])).toHaveLength(0);
    const trashed = journal.findTrashedJournal(s.id);
    expect(trashed).toBe(s.file + '.trashed');
    expect(journal.journalSetArchived(trashed, false)).toBe(true);
    expect(journal.scanJournal(['fake'])).toHaveLength(1);
  });

  it('hands the resolved common/profile MCP servers (opts.mcp) to the ACP session too, hooked last', async () => {
    const st2 = newSt();
    await start(st2, {
      prompt: 'again',
      mcp: {
        email: { type: 'stdio', command: 'npx', args: ['-y', '@codefuturist/email-mcp@0.6.0', 'stdio'], env: { XDG_CONFIG_HOME: '/etc/hooked/secrets' } },
        wiki: { type: 'http', url: 'https://wiki.example.com/mcp', headers: { Authorization: 'Bearer tok' } },
      },
    });
    const news = received().filter((m) => m.method === 'session/new');
    const neu = news[news.length - 1];
    expect(neu.params.mcpServers).toEqual([
      { name: 'email', command: 'npx', args: ['-y', '@codefuturist/email-mcp@0.6.0', 'stdio'], env: [{ name: 'XDG_CONFIG_HOME', value: '/etc/hooked/secrets' }] },
      { type: 'http', name: 'wiki', url: 'https://wiki.example.com/mcp', headers: [{ name: 'Authorization', value: 'Bearer tok' }] },
      { name: 'hooked', command: 'node', args: ['/x/mcp/server.cjs'], env: [{ name: 'HOOKED_PORT', value: '4123' }, { name: 'HOOKED_LAUNCH_KEY', value: 'launch:test' }] },
    ]);
  });

  it('recovers a turn whose agent went silent: cancel, then kill (stall watchdog)', async () => {
    process.env.HOOKED_ACP_STALL_MS = '300';
    try {
      const st2 = newSt();
      await start(st2, { prompt: 'hang and ignore everything' });
      // The fake agent never answers and ignores the cancel: the watchdog ends up killing it,
      // which runs the regular exit path instead of leaving the session busy forever.
      await until(() => st2.ended);
      expect(st2.busy).toBe(false);
      expect(st2.acpTurn).toBeFalsy();
      expect(st2.pendingAsk).toBe(null);
      // The graceful cancel was tried first, and both steps left a notice in the conversation.
      expect(received().some((m) => m.method === 'session/cancel' && m.params.sessionId === st2.acpSessionId)).toBe(true);
      const [s] = journal.scanJournal(['fake']);
      const notices = (journal.readJournal(s.file).records || []).filter((r) => r.t === 'notice').map((r) => r.message);
      expect(notices.some((m) => /stalled/.test(m))).toBe(true);
      expect(notices.some((m) => /did not react to the cancel/.test(m))).toBe(true);
    } finally {
      delete process.env.HOOKED_ACP_STALL_MS;
    }
  });
});
