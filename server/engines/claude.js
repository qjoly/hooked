/*
 * Engine `claude`: Claude Code through the Agent SDK.
 *
 * A regular engine: the session STORE (transcripts under ~/.claude/projects), the capabilities, and
 * a driver like any other. The driver's code stays in server/agent.js (claude* functions), next to
 * the registry state it shares with readLoop (canUseTool waits, prompt-cache clock, PreModelSwitch
 * hold…); this module only exposes it. The wrappers resolve those functions at call time: agent.js
 * and this module import each other.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { scanSessions, getSummary, agentTranscriptPath } from '../transcript.js';
import { buildConversation, readMessageText } from '../conversation.js';
import { buildTranscriptChanges, transcriptFileOps, transcriptOpsSig } from '../changes.js';
import { findProfile, isValidModelForProfile } from '../profiles.js';
import { isValidEffort, fetchModelGroups, fetchEfforts } from '../capabilities.js';
import { HOME, PROJECTS_DIR, readClaudeDefaults, LAUNCH_PERMISSION_MODES } from '../config.js';
import { slashCommands, rememberSdkCommands, persistedSdkCommands } from '../commands.js';
import {
  claudeStart, claudeReady, claudePrompt, claudeCancel, claudeKill, claudeSetMode, claudeSetConfig, claudeCompact,
  claudeBash, claudeRecordCommand, claudeLiveCommands, claudeToolCatalog, claudeCanSideFork, claudeSideFork,
} from '../agent.js';
import { forkClaudeSession } from './claudeFork.js';
import { claudeOneShot } from './claudeOneShot.js';
import { buildSubSessions } from '../subSessions.js';
import { buildSubagents } from '../subagents.js';
import { buildScreenshots } from '../screenshots.js';
import { latestTodos } from '../todos.js';
import { buildBackgroundJobs } from '../background.js';
import { buildWorkflows } from '../workflows.js';
import { buildTrace, readToolDetail, readToolCall } from '../trace.js';
import { transcriptSentFiles } from '../userFiles.js';
import { trashTranscript, restoreTranscript, listTrashedTranscripts } from './claudeTrash.js';
import { memoByFile } from '../transcriptCache.js';
import { withoutBridgeShadows, bridgeShadowIds, isBridgeShadow } from '../bridgeShadows.js';
import { cancelAllAccountLogins } from '../account.js';
import { listMcp, getMcp, logoutMcp, startLogin } from '../mcp.js';
import { isHideableModel } from '../../src/lib/models.js';

const conversationOf = memoByFile(buildConversation);
const subSessionsOf = memoByFile(buildSubSessions);

// The projects folder a transcript lives in (<projects>/<project>/<id>.jsonl).
const projectsDirOf = (s) => path.dirname(path.dirname(s.file));

// ── One session by id, without the full scan (the `find` hook) ─────────────────────────────────
// The scan lists every project folder (~70 readdirs) to find one id. Its answer only depends on
// (a) which project folders exist, and (b) whether `<folder>/<id>.jsonl` exists in each, plus the
// file's content. (a) changes the projects root's mtime, so the folder list is cached on it; (b)
// is one stat per folder, done on every call (a transcript created, trashed, restored or moved
// shows up at once); the content goes through the same incremental reader as the scan, so a
// growing transcript is re-folded and nothing read from it is frozen. Folders are tried in the
// scan's readdir order, so a duplicated id resolves to the same file the scan would pick.
const PROJECT_DIRS = globalThis[Symbol.for('hooked.claude.projectDirs')] ||= new Map(); // root -> { ino, mtimeMs, dirs }

function projectDirs(root) {
  let st;
  try { st = fs.statSync(root); } catch (_) { PROJECT_DIRS.delete(root); return []; }
  const hit = PROJECT_DIRS.get(root);
  if (hit && hit.ino === st.ino && hit.mtimeMs === st.mtimeMs) return hit.dirs;
  // The stat is taken BEFORE the listing: an entry added after it bumps the mtime past the one
  // recorded, so the next call lists again. Non-folders are kept (cheap ENOTDIR below), so a
  // symlink retargeted under an unchanged root cannot hide a folder.
  let names = [];
  try { names = fs.readdirSync(root); } catch (_) { return []; }
  const dirs = names.map((n) => path.join(root, n));
  PROJECT_DIRS.set(root, { ino: st.ino, mtimeMs: st.mtimeMs, dirs });
  return dirs;
}

// The summary scanSessions() + withoutBridgeShadows() would list for `id`, or null.
function findTranscriptSession(id, root = PROJECTS_DIR) {
  // A scanned id is a file name minus `.jsonl`: never a path, never `.` / `..`.
  if (typeof id !== 'string' || !id || id.includes('/') || id.includes('\\') || id === '.' || id === '..') return null;
  for (const dir of projectDirs(root)) {
    const file = path.join(dir, id + '.jsonl');
    let st;
    try { st = fs.statSync(file); } catch (_) { continue; }
    if (!st.isFile()) continue;
    const sum = getSummary(file, id);
    if (!sum || sum.agentId) continue; // flat sub-agent transcripts are not sessions (scanSessions)
    if (isBridgeShadow(sum, bridgeShadowIds())) continue; // withoutBridgeShadows drops it too
    return sum;
  }
  return null;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

// Launch modes offered by the pickers, in Claude Code's own order.
const PICKER_MODES = ['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'];

function which(bin) {
  try { return spawnSync('which', [bin], { stdio: 'ignore' }).status === 0; } catch (_) { return false; }
}

const claudeEngine = {
  id: 'claude',
  label: 'Claude',
  builtin: true,
  // Every capability: Claude Code is the reference the dashboard was built around.
  capabilities: {
    permissions: true, questions: true, plan: true, modes: true, autoApprove: true, models: true, effort: true,
    resume: true, fork: true, forkAtMessage: true, worktree: true, ephemeral: true, images: true,
    todos: true, subagents: true, backgroundJobs: true, workflows: true, screenshots: true, subSessions: true,
    trace: true, search: true, trash: true, rateLimits: true, promptCache: true, commands: true, skills: true,
    mcp: true, mcpLogin: true, memory: true, plugins: true, remoteControl: true, account: true,
    profiles: true, // connection profiles (server/profiles.js): which account or server a session talks to
    artifacts: true, // the Artifact tool's results, read by the Artifacts extension
    accounts: false, // Claude's sign-in is the account section itself (profiles, OAuth)
  },
  // Historical flavour names of the MCP lens and Skills page (desktop app).
  mcpKind: 'claude',
  skillsKind: 'claude',
  // hooked's Settings → New session defaults are Claude Code's.
  settingsDefaults: true,
  // Settings key of the versions hidden from the pickers (src/lib/models.js).
  hiddenModelsSetting: 'hiddenModels',

  detect(provider) {
    return which((provider && provider.command) || process.env.HOOKED_CLAUDE_BIN || 'claude');
  },
  available() { return null; },
  // Against the session's connection profile: a compatible server's model ids are not Claude names.
  validateModel(m, { profile, profileId } = {}) {
    const p = profile === undefined ? findProfile(profileId) : profile;
    if (!p) return `profile "${profileId}" is no longer configured`;
    return isValidModelForProfile(p, m) ? null : `unknown model: ${m}`;
  },
  validateEffort(e) { return isValidEffort(e) ? null : `unknown effort: ${e}`; },

  // ── Store ──────────────────────────────────────────────────────────────────────────────────
  // Without pi-claude-bridge's shadow transcripts: they are the model side of a pi session.
  scan() { return withoutBridgeShadows(scanSessions()); },
  find(provider, id) { return findTranscriptSession(id); },
  conversation(s) { return conversationOf(s.file); },
  // `agentId`: a line of one of its sub-agents' transcripts.
  messageText(s, uuid, agentId) {
    const fp = agentId ? agentTranscriptPath(s.id, agentId) : s.file;
    return fp ? readMessageText(fp, uuid) : null;
  },
  trace(s) { return buildTrace(s.file); },
  toolDetail(s, id) { return readToolDetail(s.file, id); },
  // A call in full; a result the CLI saved aside sits in <project>/<session>/tool-results/.
  toolCall(s, id, agentId) {
    const fp = agentId ? agentTranscriptPath(s.id, agentId, projectsDirOf(s)) : s.file;
    return fp ? readToolCall(fp, id, path.join(path.dirname(s.file), s.id, 'tool-results')) : null;
  },
  todos(s) { return latestTodos(s.file); },
  subagents(s) { return buildSubagents(s.file); },
  // A sub-agent's own run (tools, reads, edits), from its transcript; null when it has none.
  subagentDetail(s, agentId) {
    const fp = agentTranscriptPath(s.id, agentId);
    if (!fp) return null;
    return { agent: agentId, messages: buildConversation(fp, true), changes: buildTranscriptChanges(fp) };
  },
  subSessions(s) { return subSessionsOf(s.file, s.id); },
  screenshots(s) { return buildScreenshots(s.file, s.id); },
  backgroundJobs(s) { return buildBackgroundJobs(s.file); },
  workflows(s) { return buildWorkflows(s.file); },
  // Edits of the transcript, its sub-agents and its Bash commands (hook.cjs).
  fileOps(s) { return s.file ? transcriptFileOps(s.file, s.id) : new Map(); },
  fileOpsSig(s) { return s.file ? transcriptOpsSig(s.file, s.id) : null; },
  // What the session handed to the user (SendUserFile, show_*): the /api/user-file allowlist.
  toolPaths(s, agentId) {
    const fp = agentId ? agentTranscriptPath(s.id, agentId, projectsDirOf(s)) : s.file;
    return fp ? transcriptSentFiles(fp) : [];
  },
  // Trash: the transcript moves to its project's bin/ folder.
  setArchived(s, archived) { return archived ? trashTranscript(s.file) : !!restoreTranscript(s.id, projectsDirOf(s)); },
  listTrashed() { return listTrashedTranscripts(); },
  restore(provider, id) { return restoreTranscript(id); },
  context() { return null; }, // the statusline / agent-status snapshot carries it
  resumeCommand(s) { return s.id ? `claude --resume=${s.id}` : null; },
  // Utility calls (server/oneShot.js): a traceless `claude -p`.
  oneShot: (provider, prompt, opts) => claudeOneShot(provider, prompt, opts),
  // Sign-in stays the account section (account.js); only its shutdown goes through the hook.
  accounts: { shutdown: () => cancelAllAccountLogins() },

  // The pickers' lists, from the binary the SDK spawns (cf. server/capabilities.js), and the
  // defaults of ~/.claude/settings.json. `modelGroups` keeps the family grouping.
  options() {
    const groups = fetchModelGroups();
    const efforts = fetchEfforts();
    const defaults = readClaudeDefaults();
    return {
      models: groups.flatMap((g) => g.opts.map(([name, label]) => ({
        name, alias: name, label: name === g.label.toLowerCase() ? label : `${g.label} ${label}`, thinking: efforts.length ? efforts : null,
        // Family aliases (opus, sonnet…) stay in every picker.
        hideable: isHideableModel(name),
      }))),
      modelGroups: groups,
      activeModel: defaults.model,
      defaultEffort: defaults.effort,
      defaultMode: defaults.mode || null,
      thinkingLevels: efforts,
      modes: LAUNCH_PERMISSION_MODES.filter((id) => PICKER_MODES.includes(id)).map((id) => ({ id, label: id })),
    };
  },
  // Skills: ~/.claude/skills, the projects' .claude/skills, and the installed plugins' (`<plugin>:<skill>`).
  skillRoots(provider, cwds) {
    const installed = readJson(path.join(HOME, '.claude', 'plugins', 'installed_plugins.json'));
    const enabled = (readJson(path.join(HOME, '.claude', 'settings.json')) || {}).enabledPlugins || {};
    const plugins = Object.entries((installed && installed.plugins) || {}).flatMap(([key, insts]) => (insts || [])
      .filter((i) => i && i.installPath)
      .map((i) => ({ root: path.join(i.installPath, 'skills'), source: 'plugin', plugin: key.split('@')[0], enabled: enabled[key] !== false })));
    return [
      { root: path.join(HOME, '.claude', 'skills'), source: 'user' },
      ...cwds.map((cwd) => ({ root: path.join(cwd, '.claude', 'skills'), source: 'project', project: cwd })),
      ...plugins,
    ];
  },
  // MCP lens: `claude mcp list|get|login|logout`, per connection profile.
  mcp: {
    descriptor: () => ({
      editable: false, scopes: [], legacyMigrate: null, loginOpensBrowser: false,
      hint: 'health-checked live. Re-authenticate one here instead of running /mcp in a terminal.',
    }),
    list: (provider, cwd, { cached, profile }) => listMcp(cwd, { cached, profile }),
    async get(provider, cwd, name, { profile }) {
      const r = await getMcp(cwd, name, profile);
      const d = r.detail || {};
      const rows = [['Scope', d.scopeLabel], ['Status', d.status], ['Type', d.type], ['URL', d.url], ['Command', d.command], ['Args', d.args], ['Environment', d.env]];
      return { ...r, rows };
    },
    login: (provider, cwd, name, { profile }) => startLogin(cwd, name, profile),
    logout: async (provider, cwd, name, { profile }) => ({ ok: true, ...(await logoutMcp(cwd, name, profile)) }),
  },
  // The binary's built-ins and the folder's commands, plus what the CLI declared live (`live`,
  // remembered for when nothing is driven: the bundled skills only come from there).
  slashCommands(provider, cwd, live) {
    const sdk = live ? rememberSdkCommands(live.commands, live.cwd) : persistedSdkCommands();
    return slashCommands(cwd, sdk);
  },

  driver: {
    start: (st, opts, ctx) => claudeStart(st, opts, ctx),
    ready: (st) => claudeReady(st),
    prompt: (st, text, opts) => claudePrompt(st, text, opts),
    cancel: (st) => claudeCancel(st),
    kill: (st) => claudeKill(st),
    // readLoop reports the session's end (session:end) itself.
    reportsEnd: true,
    setMode: (st, mode) => claudeSetMode(st, mode),
    setConfig: (st, cfg) => claudeSetConfig(st, cfg),
    compact: (st) => claudeCompact(st),
    bash: (st, command, opts) => claudeBash(st, command, opts),
    recordCommand: (st, text) => claudeRecordCommand(st, text),
    liveCommands: (st) => claudeLiveCommands(st),
    toolCatalog: (st) => claudeToolCatalog(st),
    fork: (id, opts, ctx) => forkClaudeSession(id, opts, ctx),
    canSideFork: (st) => claudeCanSideFork(st),
    sideFork: (st, opts) => claudeSideFork(st, opts),
  },
};

export { claudeEngine, findTranscriptSession };
