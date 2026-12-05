/*
 * The server facade of extensions (docs/extensions.md): everything an extension gets from the core
 * comes through this object, never through an import, so an extension installed outside the checkout
 * resolves nothing from it. Its names are part of the contract (EXTENSION_API): removing or changing
 * one bumps the version, adding one does not. test/extensionPages.test.mjs pins them.
 *
 * Kept out of the server/index.js barrel on purpose: an ambiguous `export *` would silently drop a
 * name from it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HOOKED_DIR, HOME, PROJECTS_DIR, PI_AGENT_DIR, LAUNCH_PERMISSION_MODES, DIGEST_PROMPT_PREFIX, isValidModelArg } from '../config.js';
import { readSettings, ownSettings, writeOwnSettings } from '../settings.js';
import { launchSession, killSession, deliverReply, interruptSession, agentAlive, agentBusy, agentPendingAsk, agentLastProse, liveSessionCwds, liveSessionIds, agentSession, sideFork, canSideFork, loginEnv, sessionIdForLaunchKey, err400 } from '../agent.js';
import { readTags, setTags } from '../tags.js';
import { scanAllSessions, findSessionAny } from '../sessions.js';
import { readSessionMeta, setSessionMeta, renameGroup } from '../sessionMeta.js';
import { readWorktreeRegistry, removeWorktree, isInsidePath, createWorktree, attachWorktreeSession, autoNameBranch } from '../worktrees.js';
import { findGitConfig, worktreeOf, sweepStaleTmpPacks } from '../git.js';
import { resolveClaudeBin } from '../commands.js';
import { runPiHeadless } from '../piCli.js';
import { resultEnvelope, modelJson, objFromBraces } from '../claudeJson.js';
import { engineOf, engineForSession, sessionCapabilities, skillRootsFor } from '../providers.js';
import { oneShot } from '../oneShot.js';
import { buildConversation } from '../conversation.js';
import { currentUtilization, accountLimit } from '../utilization.js';
import { buildStats } from '../stats.js';
import { runClaude } from '../mcp.js';
import { ghRest, ghGraphql, parseItemUrl } from '../ghClient.js';
import { ghViewMany } from '../ghMeta.js';
import { headChecks } from '../github.js';
import { agentTranscriptPath } from '../transcript.js';
import { sessionTranscriptPath } from '../userFiles.js';
import { json } from '@sveltejs/kit';
import { ok, fail, readJson, toPromise } from '../../src/lib/server/respond.js';
import { broadcastEvent } from '../../src/lib/server/live.js';

const EXTENSION_API = 1;

// `reservedTags` lists the status tags features own (the registry's); `extensionActive(id)` says
// whether another extension is loaded, switched on and running.
function buildContext({ id, service, reservedTags = () => ['incognito'], extensionActive = () => false }) {
  const dataDir = path.join(HOOKED_DIR, 'extension-data', id);
  return Object.freeze({
    id,
    api: EXTENSION_API,
    service: !!service,
    // Places. `projectsDir` holds Claude Code's transcripts; `piAgentDir` (pi's agent folder) stays
    // for api 1 extensions.
    hookedDir: HOOKED_DIR,
    home: HOME,
    projectsDir: PROJECTS_DIR,
    piAgentDir: PI_AGENT_DIR,
    get dataDir() {
      fs.mkdirSync(dataDir, { recursive: true });
      return dataDir;
    },
    // Settings: the keys the extension declares in its settings.json, with their values; all of
    // hooked's settings (read only); and a write of the extension's own keys, keyed as declared
    // (`warmup`, `worktrees.cleanup`), validated as POST /api/settings does. Another key throws.
    settings: () => ownSettings(id),
    hookedSettings: readSettings,
    writeHookedSettings: (values) => writeOwnSettings(id, values),
    LAUNCH_PERMISSION_MODES,
    isValidModelArg,
    // Sessions.
    launchSession, killSession, deliverReply, interruptSession, agentAlive, agentBusy, agentPendingAsk, agentLastProse,
    liveSessionCwds, liveSessionIds, renameGroup,
    // A live driven session as { engine, cwd, sideFork }, or null; never the live entry itself.
    // `sideFork`: its engine can run ctx.sideFork on it (Claude, pi).
    agentSession: (sid) => { const st = agentSession(sid); return st ? { engine: st.engine, cwd: st.cwd || null, sideFork: canSideFork(st) } : null; },
    // One turn on a fork of a live session, with its context (cf. sideFork in agent.js).
    sideFork,
    // The session a hooked MCP server speaks for (its HOOKED_LAUNCH_KEY), null when not driven.
    sessionIdForLaunchKey,
    extensionActive,
    readTags, setTags, reservedTags, scanAllSessions, findSessionAny, readSessionMeta, setSessionMeta, buildConversation,
    sessionTranscriptPath, agentTranscriptPath,
    engineOf, engineForSession,
    // What a scanned session's provider supports (docs/providers.md, Capabilities).
    sessionCapabilities,
    // Skill folders the providers' engines read: (provider id | 'all' | none = Claude Code, cwds).
    skillRoots: skillRootsFor,
    // Worktrees and git.
    readWorktreeRegistry, removeWorktree, isInsidePath, createWorktree, attachWorktreeSession, autoNameBranch, findGitConfig, worktreeOf, sweepStaleTmpPacks,
    // One prompt, one answer, no session left (server/oneShot.js): whichever provider can run it.
    oneShot,
    // Parsers of a model's JSON answer. The CLI runners (resolveClaudeBin, loginEnv, runClaude,
    // runPiHeadless) stay for api 1 extensions; new code calls oneShot.
    resolveClaudeBin, loginEnv, runPiHeadless, runClaude, resultEnvelope, modelJson, objFromBraces,
    // GitHub, through the core's request policy (server/ghClient.js: concurrency, quotas, pauses on
    // a rate limit; `background: true` for anything nobody waits on), the cached PR summaries
    // (ghMeta) and a PR's checks.
    ghRest, ghGraphql, parseItemUrl, ghViewMany, headChecks,
    // Usage and stats.
    currentUtilization, accountLimit, buildStats, DIGEST_PROMPT_PREFIX,
    // HTTP, and an event pushed to every dashboard and app on the live stream (name, JSON data).
    json, ok, fail, err400, readJson, toPromise,
    broadcast: broadcastEvent,
    // Opens the extension's window (contributes.window, ui/Window.svelte) on every dashboard, with
    // `props`; `session` lets an incognito dashboard skip a window about a session it hides.
    // `props` also at the top level: the desktop and Android apps read a Grafana view there, as the
    // core's `showQuery` event had it (`spec`). Drop once they read `props`.
    openWindow: (props, { session = null } = {}) => broadcastEvent('extensionWindow', { ...props, extension: id, props, session }),
    log: (...args) => console.log(`[hooked] extension ${id}:`, ...args),
  });
}

export { EXTENSION_API, buildContext };
