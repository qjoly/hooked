/*
 * `acp` engine features driven by what the agent advertises, against the fake agent in its rich
 * mode ($FAKE_ACP_RICH): options learnt without a session, capabilities, model / effort checked
 * against the advertised values (effort levels per model), attachments as content blocks, the
 * agent's message ids, Vibe-shaped sub-agents and background processes, extension notices,
 * session/fork, and sessions listed by the agent (stubs, resumed from the replay).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-acp-rich-'));
process.env.HOOKED_AGENT_SESSIONS_DIR = path.join(TMP, 'journals');
process.env.HOOKED_DATA_DIR = path.join(TMP, 'data');
const AGENT = path.join(import.meta.dirname, 'fixtures', 'acp', 'fake-agent.cjs');
const LOG = path.join(TMP, 'agent.log');
const CWD = path.join(TMP, 'project');
const ELSEWHERE = path.join(TMP, 'elsewhere');
fs.mkdirSync(CWD, { recursive: true });
fs.mkdirSync(ELSEWHERE, { recursive: true });

const PROVIDER = {
  id: 'rich', engine: 'acp', label: 'Rich agent', command: process.execPath, args: [AGENT], defaultModel: 'fast',
  env: { FAKE_ACP_LOG: LOG, FAKE_ACP_RICH: '1', FAKE_ACP_LIST_CWD: ELSEWHERE },
};

let acpEngine, journal;
beforeAll(async () => {
  ({ acpEngine } = await import('../server/engines/acp.js'));
  journal = await import('../server/engines/journal.js');
});
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

const newSt = (cwd = CWD) => ({
  id: null, provider: 'rich', engine: 'acp', providerConfig: PROVIDER, cwd,
  autoApprove: true, busy: false, sdkState: 'idle', pendingAsk: null, stream: null, permissionMode: 'default',
});

function start(st, opts = {}) {
  return new Promise((resolve, reject) => {
    acpEngine.driver.start(st, { env: process.env, ...opts }, {
      setLive() {}, persistLaunch() {}, emit() {},
      done: () => resolve(st),
      failStartup: () => reject(new Error(st.error || 'start failed')),
      hookedMcp: () => null,
    });
  });
}

async function until(fn, ms = 10_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('condition not reached in time');
}

const received = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8') : '').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.dir === 'in');
const summary = (id) => journal.scanJournal(['rich']).find((s) => s.id === id);

describe('acp engine, from what the agent advertises', () => {
  let st;

  it('learns models, efforts and capabilities before any session, and removes its own session', async () => {
    expect(acpEngine.capabilitiesFor(PROVIDER)).toMatchObject({ images: false, fork: false });
    const first = await acpEngine.options(PROVIDER);
    expect(first.models.map((m) => m.name)).toEqual(['fast']);
    expect(first.warming).toBe(true);
    const o = await until(async () => { const r = await acpEngine.options(PROVIDER); return r.models.length > 1 && r; });
    expect(o.models.map((m) => m.name)).toEqual(['fast', 'smart']);
    expect(o.models[0].thinking).toEqual(['low', 'high']);
    // The options are published before the throwaway session and its folder are removed.
    const neu = received().find((m) => m.method === 'session/new');
    expect(path.basename(neu.params.cwd)).toMatch(/^hooked-acp-warm-/);
    await until(() => !fs.existsSync(neu.params.cwd) && received().some((m) => m.method === '_session/delete'));
    const msgs = received();
    expect(msgs.some((m) => m.method === 'session/prompt')).toBe(false);
    expect(acpEngine.capabilitiesFor(PROVIDER)).toMatchObject({ resume: true, images: true, fork: true, forkAtMessage: false, subagents: true, backgroundJobs: true });
  });

  it('matches the model by name and keeps the effort levels of each model', async () => {
    st = newSt();
    await start(st, { model: 'Smart', effort: 'max' });
    const sets = received().filter((m) => m.method === 'session/set_config_option').map((m) => [m.params.configId, m.params.value]);
    expect(sets).toEqual([['model', 'smart'], ['thought', 'max']]);
    expect(st.model).toBe('smart');
    expect(st.effort).toBe('max');
    const o = await acpEngine.options(PROVIDER);
    expect(Object.fromEntries(o.models.map((m) => [m.name, m.thinking]))).toEqual({ fast: ['low', 'high'], smart: ['low', 'high', 'max'] });
  });

  it('refuses a model the agent does not offer with a clear error', async () => {
    await expect(acpEngine.driver.setConfig(st, { model: 'mistral-medium-latest' })).rejects.toThrow(/model "mistral-medium-latest" is not available for this agent \(available: fast, smart\)/);
    expect(st.model).toBe('smart');
    const st2 = newSt();
    await start(st2, { model: 'nope' });
    const conv = journal.journalConversation(summary(st2.id).file);
    expect(conv.at(-1).text).toMatch(/model "nope" is not available/);
    await acpEngine.driver.kill(st2);
  });

  it('sends attachments as image and resource_link blocks, keeping the typed text in the journal', async () => {
    const img = path.join(process.env.HOOKED_DATA_DIR, 'images', 'paste-x.png');
    const up = path.join(process.env.HOOKED_DATA_DIR, 'uploads', 'k1-abcd', 'notes.txt');
    fs.mkdirSync(path.dirname(img), { recursive: true });
    fs.mkdirSync(path.dirname(up), { recursive: true });
    fs.writeFileSync(img, Buffer.from('89504e470d0a1a0a', 'hex'));
    fs.writeFileSync(up, 'first line\nsecond\n');
    const text = `Attached file: ${up}\nAttached file: /etc/hosts\n\n${img} describe the attachments`;
    await acpEngine.driver.prompt(st, text);
    const p = received().filter((m) => m.method === 'session/prompt').at(-1).params.prompt;
    expect(p.map((b) => b.type)).toEqual(['text', 'resource_link', 'image']);
    expect(p[0].text).toBe('Attached file: /etc/hosts\n\ndescribe the attachments');
    expect(p[1]).toEqual({ type: 'resource_link', uri: 'file://' + fs.realpathSync(up), name: 'notes.txt', mimeType: 'text/plain', size: 18 });
    expect(p[2]).toMatchObject({ type: 'image', mimeType: 'image/png', data: Buffer.from('89504e470d0a1a0a', 'hex').toString('base64') });
    const conv = journal.journalConversation(summary(st.id).file);
    expect(conv.filter((m) => m.role === 'user').at(-1).text).toBe(text);
  });

  it('keeps the agent\'s id of each user message', () => {
    const s = summary(st.id);
    const users = journal.journalConversation(s.file).filter((m) => m.role === 'user');
    expect(users.map((m) => m.forkUuid)).toEqual(['msg-1']);
    expect(journal.journalMessageText(s.file, 'msg-1')).toMatch(/describe the attachments$/);
  });

  it('reads sub-agents and background processes from the tool calls\' _meta', async () => {
    await acpEngine.driver.prompt(st, 'run a subagent');
    await acpEngine.driver.prompt(st, 'start a process');
    const s = summary(st.id);
    expect(acpEngine.subagents(s)).toEqual([expect.objectContaining({
      id: 'sa1', type: 'explore', description: 'Find the config', prompt: 'Find the config\nthen report', result: 'Found it in a.toml',
      turns: 3, childSessionId: 'child-1', running: false,
    })]);
    const bg = acpEngine.backgroundJobs(s);
    expect(bg.jobs.map((j) => [j.taskId, j.command, j.done, j.doneReason, j.exitCode])).toEqual([
      ['process-aa-01', 'npm run dev', false, null, null],
      ['process-bb-02', 'sleep 5', true, 'stopped', 143],
    ]);
    expect(bg.active.map((j) => j.taskId)).toEqual(['process-aa-01']);
  });

  it('shows an extension notice as the activity until the agent sends anything else', async () => {
    const p = acpEngine.driver.prompt(st, 'retry please');
    await until(() => /^retrying: rate limit — Rate limited, retrying in 2s$/.test(st.activity || ''));
    await p;
    expect(st.activity).toBe(null);
  });

  it('forks on the live process, closes the fork there and copies the journal', async () => {
    const src = summary(st.id);
    const forked = await acpEngine.driver.fork(st.id, { providerConfig: PROVIDER, source: src, cwd: CWD }, { liveSession: () => st });
    expect(forked.sessionId).toMatch(/^acp-fork-/);
    const msgs = received();
    expect(msgs.find((m) => m.method === 'session/fork').params).toEqual({ sessionId: st.id, cwd: CWD, mcpServers: [] });
    expect(msgs.some((m) => m.method === 'session/close' && m.params.sessionId === forked.sessionId)).toBe(true);
    const copy = journal.readJournal(journal.journalFile('rich', forked.sessionId));
    expect(copy.header).toMatchObject({ id: forked.sessionId, forkedFrom: st.id, cwd: CWD });
    expect(journal.journalConversation(copy.file).length).toBe(journal.journalConversation(src.file).length);
    // At a message: the agent's id goes along, the copy stops at the end of that turn.
    const at = await acpEngine.driver.fork(st.id, { providerConfig: PROVIDER, source: src, cwd: CWD, forkUuid: 'msg-1' }, { liveSession: () => st });
    expect(received().filter((m) => m.method === 'session/fork').at(-1).params.messageId).toBe('msg-1');
    expect(journal.journalConversation(journal.journalFile('rich', at.sessionId)).filter((m) => m.role === 'user')).toHaveLength(1);
    at.discard();
    expect(fs.existsSync(journal.journalFile('rich', at.sessionId))).toBe(false);
  });

  it('forks a session that is not running through a process that loads it', async () => {
    await acpEngine.driver.kill(st);
    const n = received().filter((m) => m.method === 'session/load').length;
    const forked = await acpEngine.driver.fork(st.id, { providerConfig: PROVIDER, source: summary(st.id), cwd: CWD }, { liveSession: () => null });
    const msgs = received();
    expect(msgs.filter((m) => m.method === 'session/load').length).toBe(n + 1);
    expect(forked.sessionId).toMatch(/^acp-fork-/);
    const st3 = newSt();
    await start(st3, { resumeId: forked.sessionId });
    expect(st3.id).toBe(forked.sessionId);
    await acpEngine.driver.kill(st3);
  });

  it('lists sessions the agent knows as stubs, trashes one and fills its journal on resume', async () => {
    const stub = await until(() => acpEngine.scan(PROVIDER).find((s) => s.id === 'ext-1'));
    expect(stub).toMatchObject({ provider: 'rich', title: 'Started elsewhere', project: ELSEWHERE, agentListed: true, lastTs: '2026-01-02T03:04:05Z' });
    expect(acpEngine.setArchived(stub, true)).toBe(true);
    expect(acpEngine.scan(PROVIDER).some((s) => s.id === 'ext-1')).toBe(false);
    expect(journal.journalRestore('rich', 'ext-1')).toBeTruthy();
    const st4 = newSt(ELSEWHERE);
    await start(st4, { resumeId: 'ext-1' });
    await acpEngine.driver.kill(st4);
    const listed = acpEngine.scan(PROVIDER).filter((s) => s.id === 'ext-1');
    expect(listed).toHaveLength(1);
    expect(listed[0].agentListed).toBeUndefined();
    const conv = journal.journalConversation(listed[0].file);
    expect(conv.map((m) => [m.role, m.text])).toEqual([['user', 'replayed prompt'], ['assistant', 'replayed answer']]);
    expect(conv[0].forkUuid).toBe('imported-1');
  });
});
