/*
 * Engine `pi`: the pi coding agent (earendil-works), driven in RPC mode.
 *
 * pi is multi-provider by nature (Mistral, Anthropic, OpenAI, DeepSeek… whatever it is signed in
 * to), so several hooked providers can sit on this one engine: the built-in `pi` (every model) and
 * custom ones narrowed by `models` patterns ("mistral/*"), each with its own label, defaults and
 * even its own pi profile (`agentDir`). Sessions are attributed to providers by their model
 * (cf. attributeSession in providerConfig.js).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  scanPiSessions, buildPiConversation, piMessageText, buildPiTrace, piToolDetail, latestPiTodos,
  piSubagents, piBackgroundJobs, piSubSessions, piScreenshots, piContext, piToolPaths, piSetArchived,
  scanPiOps, piListTrashed, piRestore, piToolCall,
} from '../pi.js';
import {
  piStart, piPrompt, piCancel, piCompact, piBash, piRecordCommand, piToolReport, piSetMode, piSetAutoApprove, piSetConfig, piKill, piFork, piSideFork, piOptions,
  piBinaryAvailable, piSessionsDirFor,
} from '../piAgent.js';
import { hookedPackageEnabled } from '../piHooked.js';
import { piSlashCommands } from '../piCommands.js';
import { buildPiToolCatalog } from '../llmTools.js';
import { piAccountsHook } from '../piAccounts.js';
import { PI_AGENT_DIR } from '../config.js';
import { listMcpPi, getMcpPi, saveMcpPi, removeMcpPi, migrateLegacyToml, startMcpPiLogin, logoutMcpPi } from '../piMcp.js';

const MODEL_RE = /^[A-Za-z0-9._:/@+-]{1,160}$/;
const EFFORT_RE = /^(off|minimal|low|medium|high|xhigh|max)$/;

const tilde = (p) => (p.startsWith(os.homedir() + path.sep) ? '~' + p.slice(os.homedir().length) : p);
const shellQuote = (v) => "'" + String(v).replace(/'/g, "'\\''") + "'";
const shellWord = (v) => (/^[\w./@:+=,-]+$/.test(String(v)) ? String(v) : shellQuote(v));
const agentDirOf = (provider) => (provider && provider.agentDir
  ? provider.agentDir.replace(/^~(?=\/|$)/, os.homedir())
  : PI_AGENT_DIR);

const piEngine = {
  id: 'pi',
  label: 'Pi',
  builtin: true,
  capabilities: {
    permissions: false, questions: false, plan: false, modes: false, autoApprove: false,
    models: true, effort: true, resume: true, fork: true, forkAtMessage: true,
    worktree: true, ephemeral: false, images: false,
    todos: false, subagents: false, backgroundJobs: false, workflows: false, screenshots: true, subSessions: false,
    trace: true, search: true, trash: true, rateLimits: false, promptCache: true, commands: true, skills: true,
    mcp: true, mcpLogin: false, memory: false, plugins: false, remoteControl: false, account: false, accounts: true,
    artifacts: false,
  },
  // Historical flavour names of the MCP lens and Skills page (desktop app).
  mcpKind: 'pi',
  skillsKind: 'pi',
  // The catalogue's hide list, shared by every pi-based provider (Settings → Visible models).
  hiddenModelsSetting: 'hiddenPiModels',
  // With hooked's pi package (the default), pi sessions get hooked's permission cards, questions,
  // plan mode, mode switches, the todo list and background commands; `hookedPackage: false` takes
  // them back off.
  capabilitiesFor(provider) {
    if (!hookedPackageEnabled(provider)) return this.capabilities;
    return { ...this.capabilities, permissions: true, questions: true, plan: true, modes: true, autoApprove: true, todos: true, backgroundJobs: true };
  },

  detect(provider) {
    if (piBinaryAvailable(provider)) return true;
    // No binary on PATH but a pi profile on disk (frozen launchd PATH): still worth showing.
    const dir = provider && provider.agentDir
      ? provider.agentDir.replace(/^~(?=\/|$)/, os.homedir())
      : (process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'));
    try { return fs.existsSync(dir); } catch (_) { return false; }
  },
  available(provider) {
    return piBinaryAvailable(provider)
      ? null
      : 'pi is not available on this machine: install @earendil-works/pi-coding-agent (npm i -g), set HOOKED_PI_BIN or the provider\'s `command`, or switch the provider off in the hooked settings';
  },
  validateModel(m) { return MODEL_RE.test(String(m || '')) ? null : 'invalid model: ' + m; },
  validateEffort(e) { return EFFORT_RE.test(String(e || '')) ? null : 'unknown thinking level: ' + e; },

  // ── Store ──────────────────────────────────────────────────────────────────────────────────
  // One scan per distinct profile (sessions folder); the registry attributes each session to a
  // provider. `storeKey` lets it group the providers that read the same folder.
  storeKey(provider) { return piSessionsDirFor(provider); },
  scan(provider) { return scanPiSessions(piSessionsDirFor(provider)); },
  modelRef(s) { return s.modelRef || s.model || null; },
  conversation(s) { return buildPiConversation(s.file); },
  messageText(s, uuid) { return piMessageText(s.file, uuid); },
  trace(s) { return buildPiTrace(s.file); },
  toolDetail(s, id) { return piToolDetail(s.file, id); },
  toolCall(s, id, agentId) { return agentId ? null : piToolCall(s.file, id); },
  todos(s) { return latestPiTodos(s.file); },
  subagents(s) { return piSubagents(s.file); },
  backgroundJobs(s) { return piBackgroundJobs(s.file); },
  subSessions(s) { return piSubSessions(s.file); },
  screenshots(s) { return piScreenshots(s.file); },
  context(s) { return piContext(s); },
  fileOps(s) { return scanPiOps(s.file); },
  // No sub-agent transcripts: an `agentId` has nothing of its own.
  toolPaths(s, agentId) { return agentId ? [] : piToolPaths(s.file); },
  // Trash: the session file is renamed .trashed, which pi and the scan skip.
  setArchived(s, archived) { return piSetArchived(s.file, archived); },
  listTrashed(provider) { return piListTrashed(piSessionsDirFor(provider)); },
  restore(provider, id) { return piRestore(piSessionsDirFor(provider), id); },
  // `pi --session` opens a file path or an id; a provider's profile, binary and extensions come along.
  resumeCommand(s, provider) {
    if (!s.file && !s.id) return null;
    const env = provider && provider.agentDir ? `PI_CODING_AGENT_DIR=${shellWord(agentDirOf(provider))} ` : '';
    const words = [(provider && provider.command) || 'pi', ...((provider && provider.args) || []), '--session', s.file || s.id];
    return env + words.map(shellWord).join(' ');
  },

  // As pi's own lookup: the projects' .pi/skills and .agents/skills, the agent dir's, ~/.agents/skills.
  skillRoots(provider, cwds) {
    return [
      ...cwds.flatMap((cwd) => [
        { root: path.join(cwd, '.pi', 'skills'), source: 'project', project: cwd },
        { root: path.join(cwd, '.agents', 'skills'), source: 'project', project: cwd },
      ]),
      { root: path.join(agentDirOf(provider), 'skills'), source: 'user' },
      { root: path.join(os.homedir(), '.agents', 'skills'), source: 'user' },
    ];
  },
  // MCP lens: pi's mcp.json files, edited here (pi has no `pi mcp add`), signed in with `pi mcp login`.
  mcp: {
    descriptor: () => ({
      editable: true,
      scopes: [
        { id: 'project', label: 'Project', path: '.pi/mcp.json' },
        { id: 'user', label: 'User', path: tilde(path.join(PI_AGENT_DIR, 'mcp.json')) },
      ],
      legacyMigrate: { from: 'config.toml', to: tilde(path.join(PI_AGENT_DIR, 'mcp.json')), note: 'pi 1.6 no longer reads it, so they are inactive' },
      loginOpensBrowser: true,
      hint: 'HTTP health-checked live. Stdio servers stay « configured ». Add, edit, enable, disable or remove them here.',
    }),
    list: (provider, cwd, { check }) => listMcpPi(cwd, { check }),
    get(provider, cwd, name) {
      const d = getMcpPi(cwd, name);
      const rows = [
        ['Scope', d.scopeLabel || d.scope], ['State', d.state], ['Transport', d.transport], ['URL', d.url],
        ['Command', d.command], ['Args', d.args ? JSON.stringify(d.args) : null], ['Environment', d.env ? JSON.stringify(d.env) : null],
        ['Headers', d.headers ? JSON.stringify(d.headers) : null], ['Enabled', d.enabled === false ? 'false' : 'true'],
      ];
      return { ...d, rows };
    },
    save: (provider, { cwd, scope, name, config }) => saveMcpPi({ cwd, scope, name, config }),
    remove: (provider, { cwd, scope, name }) => removeMcpPi({ cwd, scope, name }),
    migrate: (provider, { cwd }) => migrateLegacyToml({ cwd }),
    login: (provider, cwd, name) => startMcpPiLogin(cwd, name),
    async logout(provider, cwd, name) {
      const r = await logoutMcpPi(cwd, name);
      if (!r.ok) throw new Error(r.error || r.output || 'pi mcp logout failed');
      return r;
    },
  },

  // ── Driver ─────────────────────────────────────────────────────────────────────────────────
  driver: {
    start: piStart,
    prompt: (st, text) => piPrompt(st, text),
    cancel: (st) => piCancel(st).then(() => null),
    compact: piCompact,
    // Bash mode of the composer (`!cmd`, `!!cmd`), cf. runDriverCommand in agent.js.
    bash: piBash,
    recordCommand: piRecordCommand,
    setMode: piSetMode,
    setConfig: (st, { model, effort }) => piSetConfig(st, { model, thinking: effort }),
    kill: piKill,
    fork: piFork,
    // One prompt on a throwaway fork, tools refused (cf. sideFork in agent.js, extensions/learning).
    sideFork: (st, opts) => piSideFork(st, opts),
    // A question card of the hooked package (or another extension's dialog), cf. piHooked.js.
    answerQuestion: (st, ask, { answers }) => ask.resolve({ behavior: 'allow', answers }),
    setAutoApprove: piSetAutoApprove,
    liveCommands: () => null,
    // "Tools sent to the model" (Settings): the hooked package's report, cf. buildPiToolCatalog.
    toolCatalog: async (st) => {
      const report = await piToolReport(st).catch(() => null);
      return report ? { available: true, ...buildPiToolCatalog(report) } : null;
    },
  },
  options: (provider) => piOptions(provider),
  // Utility calls (server/oneShot.js); piCli.js imports this engine's modules back, hence lazy.
  oneShot: (provider, prompt, opts) => import('../piCli.js').then((m) => m.piOneShot(provider, prompt, opts)),
  slashCommands: (provider, cwd, live) => (live ? live.commands : piSlashCommands(cwd)),
  // pi's model-provider logins (`pi auth`); wrapped because piAccounts.js sits in an import cycle.
  accounts: {
    scope: (p) => piAccountsHook.scope(p),
    list: (p, o) => piAccountsHook.list(p, o),
    login: (p, o) => piAccountsHook.login(p, o),
    loginState: (id) => piAccountsHook.loginState(id),
    answer: (id, text) => piAccountsHook.answer(id, text),
    cancel: (id) => piAccountsHook.cancel(id),
    logout: (p, account) => piAccountsHook.logout(p, account),
    shutdown: () => piAccountsHook.shutdown(),
  },
};

export { piEngine };
