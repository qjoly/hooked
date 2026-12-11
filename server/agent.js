/*
 * Pilotage des sessions Claude Code via l'Agent SDK d'Anthropic
 * (@anthropic-ai/claude-agent-sdk). Remplace l'ancien pilotage tmux
 * (send-keys / capture-pane) : au lieu de « taper » dans un TUI et de scraper
 * son écran, on tient les sessions EN PROCESSUS avec `query()` en mode
 * streaming input/output, et on lit un flux de messages STRUCTURÉS.
 *
 * Ce que ça change, concrètement :
 *   • plus de parsing d'écran (spinner, footer de mode, ghost text…) : l'état
 *     vient de `system/session_state_changed`, `system/status`, des messages
 *     assistant et de `prompt_suggestion` ;
 *   • plus de navigation clavier pour AskUserQuestion / ExitPlanMode : le
 *     callback `canUseTool` bloque l'appel d'outil et on le résout avec la
 *     réponse de l'UI web ;
 *   • les demandes de permission d'outil deviennent répondables depuis le web
 *     (avant il fallait l'onglet Terminal, donc tmux).
 *
 * Ce que ça coûte : une session vit dans le processus hooked. Un redémarrage
 * de hooked les termine (le transcript reste sur disque → `restartSession`
 * reprend là où on en était). Le registre est épinglé sur `globalThis` pour
 * survivre aux ré-exécutions de module de Vite en dev.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { PORT, LAUNCHES_FILE, SESSION_LAUNCH_FILE, DRIVEN_FILE, PERMISSION_MODES, LAUNCH_PERMISSION_MODES } from './config.js';
import { findProfile, sessionEnvFor, planProfileMove, DEFAULT_PROFILE_ID } from './profiles.js';
import { prepareAccountDir } from './accountDir.js';
import { injectedMcpFor } from './mcpServers.js';
import { emitExtensionEvent } from './extensionEvents.js';
import { statSafe } from './util.js';
import { stripAnsi, formatLocalCommand, formatInteractiveCommand } from './localCommand.js';
import { scanSessions } from './transcript.js';
import { scanAllSessions } from './sessions.js';
import { readSettings, workspaceDir, profileForDir } from './settings.js';
import { sessionToolFiles, sessionInstructions, extensionsBooting, extensionsReady } from './extensions.js';
import { internalToken } from './auth.js';
import { getProvider, getEngine, driverFor, engineForSession, providerLaunchError, defaultProviderId, capabilitiesOf } from './providers.js';
import { refreshAgentStatus } from './agent-status.js';
import { extensionPlugins, emitTurnEnd, emitInterrupt, extensionCommand } from './agentExtensions.js';
import { toolSignature, trackToolResult } from '../src/lib/loopGuard.js';
import { buildToolCatalog } from './llmTools.js';
import { contextFromUsage, compactDue } from '../src/lib/promptCache.js';
import { joinGroup, moveToFolder, setSessionMeta, isIncognitoSession } from './sessionMeta.js';
import { createWorktree, removeWorktree, restoreWorktree, attachWorktreeSession, autoNameBranch } from './worktrees.js';

function err400(msg) { const e = new Error(msg); e.code = 400; return e; }

// Registre des sessions vivantes, épinglé sur globalThis : `npm run live` ré-exécute les modules
// server/* à la requête suivante après une modif back, ce qui recréerait un registre vide et
// perdrait les sessions en cours (elles tournent dans CE processus, pas dans un tmux détaché).
const REGISTRY = Symbol.for('hooked.agent.registry');
/** @type {Map<string, any>} */
const live = globalThis[REGISTRY] || (globalThis[REGISTRY] = new Map());

// Sessions dont le `system/init` n'est pas encore arrivé : on ne connaît pas leur session_id, mais
// on veut déjà pouvoir les annuler. Indexées par une clé de lancement temporaire.
const PENDING = Symbol.for('hooked.agent.pending');
/** @type {Map<string, any>} */
const pending = globalThis[PENDING] || (globalThis[PENDING] = new Map());

const INIT_TIMEOUT = 30000; // attente max de l'id de session au lancement

// ── Abonnés au flux d'une session (streaming temps réel vers l'UI) ───────────────────────────────
// Le SSE global (`/api/stream`) ne pousse qu'un « tick » : le client refetch alors tout le détail de
// session. C'est parfait au rythme du transcript (une écriture par message), mais inutilisable au
// rythme des tokens — on ne va pas re-livrer 1000 messages à chaque delta. D'où ce canal PAR
// SESSION : `/api/session/stream?id=` s'abonne ici et ne reçoit que les deltas.
const SUBS = Symbol.for('hooked.agent.subs');
/** @type {Map<string, Set<Function>>} */
const subs = globalThis[SUBS] || (globalThis[SUBS] = new Map());

// Coalescence : les deltas de texte arrivent par petits paquets très rapprochés. Les pousser un par
// un noierait le client en frames SSE pour un gain visuel nul (l'œil ne suit pas plus vite que
// ~15 im/s). On regroupe donc par fenêtre courte, en gardant la dernière valeur connue.
const FLUSH_MS = 60;
const flushTimers = new Map();

function subscribeAgent(id, cb) {
  if (!id || typeof cb !== 'function') return () => {};
  let set = subs.get(id);
  if (!set) { set = new Set(); subs.set(id, set); }
  set.add(cb);
  return () => {
    const cur = subs.get(id);
    if (!cur) return;
    cur.delete(cb);
    if (!cur.size) subs.delete(id);
  };
}

// Pousse immédiatement (`now`) ou à la prochaine fenêtre de coalescence.
function emitAgent(id, event, now = false) {
  const set = subs.get(id);
  if (!set || !set.size) return;
  const send = () => {
    flushTimers.delete(id);
    for (const cb of [...set]) { try { cb(event()); } catch (_) { set.delete(cb); } }
  };
  if (now) { clearTimeout(flushTimers.get(id)); return send(); }
  if (flushTimers.has(id)) return;                 // une fenêtre est déjà armée
  flushTimers.set(id, setTimeout(send, FLUSH_MS));
}

// Instantané sérialisable de ce qu'un client a besoin de savoir en direct. Volontairement PETIT :
// c'est envoyé plusieurs fois par seconde pendant qu'un tour se déroule.
function streamSnapshot(st) {
  return {
    state: st.sdkState || 'idle',
    busy: !!st.busy,
    activity: st.activity || null,
    text: (st.stream && st.stream.text) || '',
    thinking: (st.stream && st.stream.thinking) || '',
    tool: (st.stream && st.stream.tool) || null,
    ended: !!st.ended,
  };
}

// ── Environnement du shell de login ──────────────────────────────────────────────────────────────
// L'ancien pilotage tmux lançait `claude` via `$SHELL -l -i -c …` : le profil de l'utilisateur
// (~/.zprofile, ~/.zshrc…) était donc sourcé, et chaque session héritait du PATH et des variables
// qu'il y déclare. L'Agent SDK, lui, spawne le CLI avec l'environnement de hooked — sous launchd
// c'est un PATH figé au moment de l'installation du service. Mesuré sur une vraie machine : 26
// entrées de PATH perdues (`~/.krew/bin`, `~/.nix-profile/bin`, `~/go/bin`, `~/.local/bin`, `/sbin`,
// `/usr/sbin`, `/opt/podman/bin`…) et des variables réelles avec (`GITHUB_TOKEN`,
// `NIX_SSL_CERT_FILE`, `K9S_CONFIG_DIR`…). Concrètement : un `kubectl` qui ne trouve plus son plugin
// d'auth OIDC, un `gh` sans token. On reproduit donc explicitement ce que `-l -i` faisait.
//
// Résolu UNE fois par processus (~1,8 s de shell de login sur une config chargée), en asynchrone et
// mis en cache sur globalThis. Lancé dès l'import pour que le premier lancement n'attende rien.
const LOGIN_ENV = Symbol.for('hooked.agent.loginEnv');
const LOGIN_ENV_TIMEOUT = 8000;
// Marqueur émis AVANT `env -0` : un profil bavard (mise activate, message du jour…) écrit sur stdout,
// on ne garde donc que ce qui suit la sentinelle.
const ENV_SENTINEL = '__HOOKED_ENV__';
// Variables qui décrivent le shell RÉSOLVEUR, pas la session : les injecter serait faux (un `PWD`
// qui ne correspond pas au cwd de la session) ou périmé (état de session mise/tmux du résolveur).
const ENV_SKIP = new Set(['PWD', 'OLDPWD', 'SHLVL', '_', 'TMUX', 'TMUX_PANE', 'MISE_SHELL']);
const isSkippedEnvKey = (k) => ENV_SKIP.has(k) || k.startsWith('__MISE_');

// Parse la sortie de `printf "<sentinelle>\0"; env -0` → objet. Pur/testable.
// `env -0` (NUL comme séparateur) plutôt que des lignes : une variable multi-lignes ne casse rien.
function parseEnvBlock(out) {
  const parts = String(out).split('\0');
  const at = parts.indexOf(ENV_SENTINEL);
  const env = {};
  for (const entry of parts.slice(at + 1)) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const k = entry.slice(0, eq);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || isSkippedEnvKey(k)) continue;
    env[k] = entry.slice(eq + 1);
  }
  return env;
}

// PORT / HOST appartiennent au serveur HTTP de hooked (adapter-node les lit), pas aux sessions.
// Tant qu'ils traînent dans l'environnement, tout serveur de dev lancé depuis une session les
// ramasse : un `ng serve --port 4201` annonce « Environment variable "PORT" detected. Using port
// 4123 » et repart sur le port du dashboard. Le service les porte forcément — adapter-node ne
// sait lire ces deux noms que dans process.env — donc c'est ici, à la frontière avec les
// process enfants, qu'on les retire.
//
// PI_CODING_AGENT is pi's mark on its own children (pi sets it on its process at startup). hook.cjs
// ignores any Claude Code carrying it, since that is pi-claude-bridge's model process, not a
// session. A hooked started from a pi shell (`npm run live` run by a pi session) would otherwise
// pass the mark down to every Claude session it drives, and their hooks would go silent.
const SERVER_ONLY_ENV = ['PORT', 'HOST', 'PI_CODING_AGENT'];

function withoutServerEnv(env) {
  const out = { ...env };
  for (const k of SERVER_ONLY_ENV) delete out[k];
  return out;
}

// Environnement effectif d'une session : celui de hooked, PUIS le profil par-dessus — même ordre
// qu'avant (tmux passait l'env de hooked au pane, le shell de login le complétait). Ne rejette
// jamais : si le shell de login échoue ou traîne, on retombe sur l'env de hooked (comportement
// dégradé mais fonctionnel) en le signalant une fois dans les logs.
function loginEnv() {
  if (globalThis[LOGIN_ENV]) return globalThis[LOGIN_ENV];
  const shell = process.env.SHELL || '/bin/zsh';
  /*
   * The probe below needs a POSIX shell that understands `-l -i -c` and `env -0`. Windows has
   * none unless SHELL points at one (Git Bash does), and hooked started from PowerShell has no
   * SHELL at all — so the probe spawned /bin/zsh, failed with ENOENT, and printed a warning
   * about a missing login environment on every boot. There is nothing to read there: the
   * process environment already IS the user's environment.
   */
  if (process.platform === 'win32' && !process.env.SHELL) {
    globalThis[LOGIN_ENV] = Promise.resolve(withoutServerEnv(process.env));
    return globalThis[LOGIN_ENV];
  }
  globalThis[LOGIN_ENV] = new Promise((resolve) => {
    let timer = null;
    let settled = false;
    const finish = (env, why) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!env || !env.PATH) {
        console.log(`[hooked] could not read the login shell environment (${shell}): sessions will `
          + 'inherit the hooked process PATH only' + (why ? ` — ${why}` : ''));
        return resolve(withoutServerEnv(process.env));
      }
      resolve(withoutServerEnv({ ...process.env, ...env }));
    };
    // `spawn` rather than `execFile`, for its two options that make the deadline below real:
    // `detached` (the probe leads its own process group, so the kill takes down whatever the profile
    // started behind it — execFile drops that option) and `stdio.stdin: ignore` (a profile that asks
    // for something, an SSH passphrase say, reads EOF instead of waiting on input that never comes).
    const child = spawn(shell, ['-l', '-i', '-c', `printf '${ENV_SENTINEL}\\0'; env -0`],
      // stderr dropped rather than piped: nothing reads it, and a chatty profile would fill the
      // pipe and block the shell for good.
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { if (out.length < (4 << 20)) out += d; });
    child.on('error', (e) => finish(null, (e && e.message) || String(e)));
    child.on('close', () => finish(parseEnvBlock(out)));
    // The deadline is OURS, and no longer execFile's `timeout` option: that one sends a SIGTERM an
    // interactive shell ignores, and its callback waits for stdout to close anyway — which a
    // grandchild of the shell keeps open. One `keychain` stuck in .zshrc was therefore enough to
    // leave this promise pending FOREVER: `query()` was never called and every launch failed with
    // « agent sdk session did not start within 30s », with nothing in the logs.
    timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { try { child.kill('SIGKILL'); } catch (_) {} }
      finish(null, `no answer within ${LOGIN_ENV_TIMEOUT / 1000}s`);
    }, LOGIN_ENV_TIMEOUT);
    timer.unref?.();
  });
  return globalThis[LOGIN_ENV];
}
loginEnv(); // pré-chauffage : la résolution démarre à l'import, pas au premier lancement

// ── File d'entrée poussable ───────────────────────────────────────────────────────────────────────
// L'Agent SDK consomme un AsyncIterable de SDKUserMessage. On en fabrique un qu'on peut alimenter
// depuis l'extérieur (chaque réponse de l'UI web = un push), et qu'on ferme pour terminer la session.
function makeInputQueue() {
  const buffer = [];
  let waiter = null;
  let closed = false;
  return {
    push(msg) {
      if (closed) return false;
      if (waiter) { const w = waiter; waiter = null; w({ value: msg, done: false }); }
      else buffer.push(msg);
      return true;
    },
    close() {
      closed = true;
      if (waiter) { const w = waiter; waiter = null; w({ value: undefined, done: true }); }
    },
    get closed() { return closed; },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (buffer.length) return Promise.resolve({ value: buffer.shift(), done: false });
          if (closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => { waiter = resolve; });
        },
      };
    },
  };
}

// Message utilisateur au format attendu par le SDK.
function userMessage(text) {
  return {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: String(text) }] },
    parent_tool_use_id: null,
  };
}

// « La session travaille » / « elle a fini ». Deux helpers plutôt qu'une affectation directe parce
// qu'une ATTENTE en cours (question, plan, permission) prime sur tout : tant que la promesse
// `canUseTool` n'est pas résolue, Claude est bloqué sur toi, et un message d'activité tardif ne doit
// pas repeindre la session en « working » alors que la carte est affichée.
function markRunning(st) { if (st.pendingAsk) return; st.sdkState = 'running'; st.busy = true; }
function markIdle(st) { if (st.pendingAsk) return; st.sdkState = 'idle'; st.busy = false; }

// ── Dérivation de l'état depuis le flux de messages (pur, testable) ──────────────────────────────
// `st` = l'entrée de registre (mutée en place). Renvoie true si l'état visible a changé.
// Les cas traités correspondent 1:1 à ce que l'ancien code lisait à l'écran :
//   status/requesting + session_state_changed → « ça mouline » (ex-spinner)
//   assistant tool_use                        → verbe d'activité (ex-gérondif du spinner)
//   assistant text                            → dernière prose (ex-lastPaneProse)
//   prompt_suggestion                         → follow-up suggéré (ex-ghost text DIM)
// The prompt-cache clock runs from the START of each API request. Two signals mark one on the
// stream: the CLI's `status: requesting` (once per request) and the first stream event of the
// response (`message_start`), for CLIs that skip the status message.
function isRequestStart(msg) {
  if (!msg) return false;
  if (msg.type === 'system' && msg.subtype === 'status' && msg.status === 'requesting') return true;
  return msg.type === 'stream_event' && !!msg.event && msg.event.type === 'message_start';
}

function applyMessage(st, msg) {
  if (!msg || typeof msg !== 'object') return false;
  switch (msg.type) {
    case 'system':
      if (msg.subtype === 'init') {
        st.model = msg.model || st.model;
        st.permissionMode = msg.permissionMode || st.permissionMode;
        if (msg.effort) st.effort = msg.effort;
        st.cwd = msg.cwd || st.cwd;
        st.capabilities = msg.capabilities || null;
        if (Array.isArray(msg.tools)) st.initTools = msg.tools;
        return true;
      }
      if (msg.subtype === 'status') {
        // 'requesting' = requête modèle en vol, 'compacting' = compaction : les deux « moulinent ».
        if (msg.status === 'requesting' || msg.status === 'compacting') markRunning(st);
        else markIdle(st);
        if (msg.status === 'compacting') st.activity = 'Compacting';
        if (msg.permissionMode) st.permissionMode = msg.permissionMode;
        return true;
      }
      if (msg.subtype === 'compact_boundary') {
        // The conversation was replaced by a summary: the cached prefix matches nothing the next
        // request sends — that request writes a fresh, much smaller one. Until it lands, the cache
        // clock and the context size are unknown.
        st.lastRequestAt = null;
        st.lastUsage = null;
        return true;
      }
      if (msg.subtype === 'session_state_changed') {
        // Autoritaire QUAND il arrive — mais tous les CLI ne l'émettent pas (mesuré : un tour
        // complet peut n'en produire aucun), d'où les autres signaux d'activité ci-dessous.
        if (msg.state === 'running') markRunning(st);
        else if (msg.state === 'idle') markIdle(st);
        else if (msg.state === 'requires_action') { st.sdkState = 'requires_action'; st.busy = false; }
        return true;
      }
      return false;
    case 'assistant': {
      // Un message assistant arrive = le tour est EN COURS (il n'est clos que par `result`).
      markRunning(st);
      const blocks = (msg.message && msg.message.content) || [];
      let changed = true;
      for (const b of blocks) {
        if (b.type === 'tool_use') { st.activity = b.name || st.activity; changed = true; }
        else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          st.lastProse = b.text.trim().slice(0, 8000);
          changed = true;
        }
      }
      return changed;
    }
    case 'result':
      // Fin de tour : autoritaire, y compris sur une attente restée en l'air.
      st.busy = false;
      st.activity = null;
      st.sdkState = 'idle';
      st.stream = null;   // le transcript porte désormais le tour : le tampon d'affichage n'a plus lieu d'être
      st.lastResult = { costUsd: msg.total_cost_usd || 0, turns: msg.num_turns || 0, isError: !!msg.is_error };
      st.lastUsage = contextFromUsage(msg.usage) || st.lastUsage;
      // End of hooked's own /compact (cf. startAutoCompact): the suggestion on screen stays the one
      // of the last real turn.
      if (st.autoCompacting) {
        st.autoCompacting = false;
        st.dropNextSuggestion = true;
      }
      // Une nouvelle réponse rend la suggestion précédente périmée : elle sera republiée si besoin.
      return true;
    case 'stream_event': {
      // Aperçu live d'un message assistant en cours d'écriture (option `includePartialMessages`).
      // Format : les évènements bruts de l'API (`message_start`, `content_block_start`,
      // `content_block_delta`, …). Le message BUFFERISÉ qui suit reste la source autoritaire (c'est
      // lui qui alimente lastProse et le transcript) ; ceci n'est qu'un tampon d'affichage.
      const ev = msg.event;
      if (!ev) return false;
      // Des deltas qui arrivent sont en soi la preuve que la session travaille. C'est le signal le
      // plus fiable dont on dispose : `session_state_changed` n'est pas émis par tous les CLI, et
      // `status` ne tombe qu'une fois par requête modèle.
      markRunning(st);
      // Un tour comporte plusieurs messages assistant (un par salve d'outils). On repart à zéro à
      // chaque nouveau message : les précédents sont déjà tombés dans le transcript, les réafficher
      // les dupliquerait.
      if (ev.type === 'message_start') { st.stream = { text: '', thinking: '', tool: null, types: {} }; return true; }
      if (!st.stream) st.stream = { text: '', thinking: '', tool: null, types: {} };
      if (ev.type === 'content_block_start') {
        const t = ev.content_block && ev.content_block.type;
        st.stream.types[ev.index] = t;
        // Un bloc tool_use qui commence : on connaît le nom de l'outil avant même son input complet.
        if (t === 'tool_use' && ev.content_block.name) { st.stream.tool = ev.content_block.name; return true; }
        return false;
      }
      if (ev.type === 'content_block_delta') {
        const d = ev.delta || {};
        if (d.type === 'text_delta' && typeof d.text === 'string') st.stream.text += d.text;
        // Le raisonnement : affiché en retrait dans l'UI. Selon le modèle et `thinking.display`, le
        // texte peut être vide (le bloc arrive quand même) — c'est alors juste un signal « ça pense ».
        else if (d.type === 'thinking_delta' && typeof d.thinking === 'string') st.stream.thinking += d.thinking;
        // Un type de delta inconnu (signature, citations…) n'ajoute rien à afficher, mais markRunning
        // a tourné : c'est quand même une nouvelle pour l'UI, d'où `true` dans tous les cas.
        return true;
      }
      return true;
    }
    case 'prompt_suggestion':
      if (st.dropNextSuggestion) { st.dropNextSuggestion = false; return false; }
      st.followup = typeof msg.suggestion === 'string' && msg.suggestion.trim() ? msg.suggestion.trim() : null;
      return true;
    case 'tool_use_summary':
      // Résumé d'une salve d'outils (« Searched for 6 patterns… ») : ce n'est pas de la prose de
      // Claude, on ne l'enregistre donc PAS comme lastProse (l'ancien code l'excluait aussi).
      return false;
    default:
      return false;
  }
}

// ── Attentes en cours (question / plan / permission) ─────────────────────────────────────────────
// Un seul « hand-off » à la fois par session : Claude bloque sur l'appel d'outil, donc il n'y a
// jamais deux attentes concurrentes sur l'agent principal.
function setPendingAsk(st, ask) {
  st.pendingAsk = ask;
  st.sdkState = 'requires_action';
  st.busy = false;
}
function clearPendingAsk(st) {
  st.pendingAsk = null;
  st.sdkState = 'running';
  st.busy = true;
}
// Pushes the session's live snapshot now, for a change made outside the agent's own loop (a
// pending ask set by an HTTP route, cf. server/prApprovals.js).
function notifyAgent(st) {
  if (!st) return;
  if (st._emit) st._emit(true);
  else emitAgent(st.id, () => streamSnapshot(st), true);
}

// Règle « ne me redemande plus pour ce genre d'appel ». Le bridge du CLI fournit d'ordinaire des
// `suggestions` toutes prêtes (elles portent le bon `ruleContent`, ex. `Bash(kubectl:*)`) et il faut
// les préférer. Mais elles peuvent être absentes — et dans ce cas, renvoyer une liste vide ne
// persiste RIEN : l'utilisateur clique « Allow always » et se fait redemander à l'appel suivant.
// D'où ce repli, une règle de session sur le nom de l'outil.
function alwaysAllowRules(toolName, suggestions) {
  if (Array.isArray(suggestions) && suggestions.length) return suggestions;
  return [{ type: 'addRules', rules: [{ toolName }], behavior: 'allow', destination: 'session' }];
}

// Demande de permission d'outil présentée comme une AskUserQuestion à 3 options : l'UI web réutilise
// telle quelle son composant Question (aucune UI nouvelle à écrire), et on retrouve enfin la
// possibilité d'approuver un outil depuis le web — ce qui passait avant par l'onglet Terminal (tmux).
function permissionQuestion(toolName, opts, agent = 'Claude') {
  const title = (opts && opts.title) || `${agent} wants to use ${toolName}`;
  return [{
    question: title + ' — allow?',
    header: 'Permission',
    multiSelect: false,
    options: [
      { label: 'Allow once', description: (opts && opts.description) || 'Run this call only.' },
      { label: 'Allow always', description: 'Run it and stop asking for this kind of call in this session.' },
      { label: 'Deny', description: `Refuse the call and let ${agent} choose another route.` },
    ],
  }];
}

// ── Lancement / cycle de vie ─────────────────────────────────────────────────────────────────────

// hooked's own MCP server (mcp/server.cjs) is what gives a session the add_review_comment /
// reply_review_comment tools that the Review lens prompts rely on. It is only
// registered project-scope (this repo's .mcp.json): a session launched in ANY OTHER repo has no
// hooked tools at all unless we pass them explicitly. So every launch carries an `mcpServers`
// entry pointing at mcp/server.cjs by ABSOLUTE path (a relative one resolves against the session's
// cwd). The repo root can't be derived from import.meta.dirname alone: in dev these modules run
// from <repo>/server, but the prod bundle (adapter-node) runs them from build/server/chunks —
// hence the candidate list. process.cwd() first: both `npm run live` and `node build` run at repo
// root.
const MCP_SERVER_CANDIDATES = [
  path.join(process.cwd(), 'mcp', 'server.cjs'),
  path.join(import.meta.dirname, '..', 'mcp', 'server.cjs'),
  path.join(import.meta.dirname, '..', '..', 'mcp', 'server.cjs'),
  path.join(import.meta.dirname, '..', '..', '..', 'mcp', 'server.cjs'),
];

// The `hooked` MCP server entry injected into every launch, or null when mcp/server.cjs can't be
// located (launch proceeds without hooked tools, as before). Resolved on every launch: the
// checkout may move. HOOKED_PORT is pinned so the proxy dials the hooked instance that launched
// the session, not the default port. Additive (no strictMcpConfig): the session's own user/project
// MCP servers stay loaded. HOOKED_LAUNCH_KEY identifies the launching session to the proxy: the CLI
// exposes no session id to its MCP servers, and a `start_session` issued from that session hands
// the key back so the new session joins the caller's group (cf. launchSession `parentKey`).
function hookedMcpServer(launchKey) {
  const server = MCP_SERVER_CANDIDATES.find((p) => { const st = statSafe(p); return st && st.isFile(); });
  if (!server) return null;
  // HOOKED_TOKEN: the proxy's bearer credential (server/auth.js). Handed over whatever the auth
  // setting, so switching auth on does not cut the tools of the sessions already running. The
  // token lives in memory only and dies with this process, like the sessions that carry it.
  const env = { HOOKED_PORT: String(PORT), HOOKED_TOKEN: internalToken() };
  if (launchKey) env.HOOKED_LAUNCH_KEY = launchKey;
  const settings = readSettings();
  if (settings.sessionSchedules !== false) env.HOOKED_SESSION_SCHEDULES = '1';
  // The tools and instructions of the extensions switched on, decided now: a session keeps them
  // until it restarts.
  env.HOOKED_EXTENSION_TOOLS = sessionToolFiles('id', settings).join(',');
  const instructions = sessionInstructions(settings);
  if (instructions) env.HOOKED_EXTENSION_INSTRUCTIONS = instructions;
  return { command: 'node', args: [server], env };
}

// Session id of the driven session launched under `launchKey` (null when unknown / not started).
function sessionIdForLaunchKey(launchKey) {
  if (!launchKey) return null;
  for (const st of live.values()) if (st.launchKey === launchKey && st.id) return st.id;
  return null;
}

// Claude Code tools the CLI keeps off when an SDK launches it, though a terminal session has them:
// Artifact (with ArtifactComments / ArtifactData: claude.ai artifacts, slides and designs, the
// desktop app's Artifacts lens) and the task list (TaskCreate / TaskGet / TaskList / TaskUpdate,
// read back by server/todos.js). A value the user's profile sets wins, so CLAUDE_CODE_ARTIFACT=0
// there still keeps Artifact off. The account and organisation gates (WebFetch, Projects,
// ClaudeDesign…) stay the CLI's to decide. Adding a tool changes the cached prefix: a session
// launched or resumed after this list changes re-caches once.
const TERMINAL_TOOLS_ENV = { CLAUDE_CODE_ARTIFACT: '1', CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' };

function withTerminalTools(env) {
  return { ...TERMINAL_TOOLS_ENV, ...env };
}

// Options SDK communes. `settingSources` est laissé par défaut (tous) : c'est ce qui fait que les
// hooks globaux de ~/.claude/settings.json — donc hook.cjs, donc events.jsonl — continuent de
// s'exécuter pour les sessions lancées par hooked, exactement comme pour le CLI interactif. Sans ça
// on perdrait d'un coup les questions/plans en attente, les todos, les jobs de fond, la statusline…
function sdkOptions({ cwd, model, effort, permissionMode, resumeId, st, env, mcp, instructions, plugins }) {
  const opts = {
    cwd,
    // `env` replaces the CLI's environment, so the bare process env stands in when none is given.
    env: withTerminalTools(env || process.env),
    // Aperçu live des messages assistant (évènements `stream_event`) → c'est ce qui permet de voir
    // la réponse s'écrire au fil de l'eau au lieu d'attendre le flush du message. Coût : beaucoup
    // plus de trafic sur le transport stdio, négligeable en local.
    includePartialMessages: true,
    persistSession: true,
    forkSession: false,
    permissionMode: permissionMode && permissionMode !== 'default' ? permissionMode : undefined,
    model: model || undefined,
    effort: effort || undefined,
    resume: resumeId || undefined,
    abortController: st.abort,
    // Le SDK résout lui-même le binaire Claude Code empaqueté ; override utile si hooked tourne
    // avec un claude installé ailleurs (ex. build local).
    pathToClaudeCodeExecutable: process.env.HOOKED_CLAUDE_BIN || undefined,
    // Suggestions de prompt suivant : c'était le ghost text DIM lu dans la pane, il arrive
    // maintenant en message `prompt_suggestion`.
    promptSuggestions: true,
    canUseTool: (toolName, toolInput, ctx) => handleToolPermission(st, toolName, toolInput, ctx),
    hooks: { PreModelSwitch: [{ hooks: [(input) => preModelSwitchHook(st, input)] }] },
    stderr: (data) => { st.stderr = String(data).slice(-4000); },
  };
  // Outils hooked (reply/resolve review comment…) même hors de ce repo — cf. hookedMcpServer().
  // The servers the user shares across accounts, or dedicates to this profile (cf.
  // server/mcpServers.js), then hooked's own, whose name is reserved so nothing can shadow it.
  const hookedMcp = hookedMcpServer(st.launchKey);
  const servers = { ...(mcp || {}), ...(hookedMcp ? { hooked: hookedMcp } : {}) };
  if (Object.keys(servers).length) opts.mcpServers = servers;
  if (plugins && plugins.length) opts.plugins = plugins;
  // Settings → System prompt, after Claude Code's own. The CLI records the prompt at a session's
  // first request and reuses it on resume, so a change reaches new sessions and never breaks the
  // cache of a running one.
  if (instructions) opts.systemPrompt = { type: 'preset', preset: 'claude_code', append: instructions };
  return opts;
}

// What every engine gets at launch, whatever it can use of it: Settings → System prompt
// (`instructions`) and the extensions' Claude Code plugins (`plugins`, [{ type: 'local', path }]).
function launchInputs(cwd) {
  return { instructions: readSettings().systemPromptAppend || null, plugins: extensionPlugins({ cwd }) };
}

// `canUseTool` : Claude est BLOQUÉ tant que la promesse n'est pas résolue. Trois cas.
//
// À noter : le CLI ne consulte ce callback que lorsqu'il AURAIT demandé de toute façon. Un appel
// couvert par les règles de l'utilisateur, ou jugé sans risque par le classifieur du mode `auto`,
// n'arrive jamais ici. Ce qui atterrit ici est donc, par construction, ce que Claude Code juge digne
// d'une question — et sans `autoApprove` la session reste plantée sur une carte à valider à la main.
function handleToolPermission(st, toolName, toolInput, ctx) {
  // Les deux outils de HAND-OFF ne sont jamais auto-approuvés : ce sont eux qui portent la question
  // ou le plan qu'on veut voir arriver dans l'UI. C'est toute la différence avec
  // `permissionMode: 'bypassPermissions'`, qui décide en amont du callback.
  const HANDOFF = toolName === 'AskUserQuestion' || toolName === 'ExitPlanMode';
  if (st.autoApprove && !HANDOFF) return Promise.resolve({ behavior: 'allow' });
  // The PR approval is itself the question to the user: asking first whether it may ask is noise.
  if (toolName === 'mcp__hooked__request_pr_approval') return Promise.resolve({ behavior: 'allow' });
  return new Promise((resolve) => {
    let ask;
    // The dashboard answers in the shape shared by every engine; the SDK gets its own.
    const finish = (answer) => {
      clearPendingAsk(st);
      resolve(sdkPermissionResult(ask, answer));
      const target = answer && answer.behavior === 'allow' ? planTarget(ask, answer) : null;
      if (target && st.q) st.q.setPermissionMode(target).then(() => { st.permissionMode = target; }).catch(() => {});
    };
    if (ctx && ctx.signal) ctx.signal.addEventListener('abort', () => finish(null), { once: true });

    if (toolName === 'AskUserQuestion') {
      ask = {
        kind: 'question',
        id: 'ask:' + (ctx && ctx.toolUseID ? ctx.toolUseID : Date.now()),
        toolUseID: ctx && ctx.toolUseID,
        input: toolInput,
        questions: Array.isArray(toolInput && toolInput.questions) ? toolInput.questions : [],
        resolve: finish,
      };
    } else if (toolName === 'ExitPlanMode') {
      ask = {
        kind: 'plan',
        id: 'plan:' + (ctx && ctx.toolUseID ? ctx.toolUseID : Date.now()),
        toolUseID: ctx && ctx.toolUseID,
        plan: typeof (toolInput && toolInput.plan) === 'string' ? toolInput.plan : '',
        resolve: finish,
      };
    } else {
      ask = {
        kind: 'permission',
        id: 'perm:' + (ctx && ctx.toolUseID ? ctx.toolUseID : Date.now()),
        toolUseID: ctx && ctx.toolUseID,
        toolName,
        input: toolInput,
        suggestions: (ctx && ctx.suggestions) || [],
        // `decisionReason` dit POURQUOI le CLI a escaladé cet appel (règle `ask` de l'utilisateur vs
        // jugement du classifieur du mode auto), `matchedAskRule` est posé quand c'est une règle
        // explicite. On les remonte pour que la carte puisse l'afficher au lieu d'un « allow? » nu.
        reason: (ctx && (ctx.decisionReason || ctx.description)) || null,
        askRule: (ctx && ctx.matchedAskRule) || null,
        questions: permissionQuestion(toolName, ctx),
        resolve: finish,
      };
    }
    setPendingAsk(st, ask);
  });
}

const KEEP_PLANNING = 'Keep planning: the plan was not approved yet.';

// Mode an approved plan switches to (`approve` → acceptEdits, `approve-auto` → auto), or null.
function planTarget(ask, answer) {
  if (!ask || ask.kind !== 'plan' || !answer) return null;
  return answer.action === 'approve-auto' ? 'auto' : answer.action === 'approve' ? 'acceptEdits' : null;
}

// A dashboard answer (`{ behavior, allowAlways?, answers?, freeTextAnswer?, action?, feedback?,
// message? }`, cf. docs/providers.md) → the SDK's PermissionResult for this ask. Pure, exported
// for the tests.
function sdkPermissionResult(ask, answer) {
  if (!answer || typeof answer !== 'object' || !ask) return answer;
  if (answer.behavior === 'deny') {
    const message = answer.message || (ask.kind === 'plan' ? (answer.feedback || KEEP_PLANNING) : null);
    return message ? { behavior: 'deny', message } : { behavior: 'deny' };
  }
  if (answer.behavior !== 'allow') return answer;
  if (ask.kind === 'question') {
    let answers = answer.answers || {};
    if (typeof answer.freeTextAnswer === 'string') {
      const first = (ask.questions || [])[0];
      answers = first ? { [first.question]: answer.freeTextAnswer } : {};
    }
    return { behavior: 'allow', updatedInput: { ...(ask.input || {}), answers } };
  }
  if (ask.kind === 'permission' && answer.allowAlways) {
    return { behavior: 'allow', updatedPermissions: alwaysAllowRules(ask.toolName, ask.suggestions) };
  }
  return { behavior: 'allow' };
}

// Boucle de lecture du flux : c'est elle qui tient l'état à jour. Ne rejette jamais — une erreur
// est enregistrée sur l'entrée de registre et la session passe en 'ended'.
// Combien de temps un appelant accepte d'attendre qu'une session reprise devienne prête. Plus court
// que le chien de garde (30 s) : au-delà, mieux vaut rendre la main que faire mariner une requête.
const READY_TIMEOUT = 15000;

// Résout les attentes de disponibilité. Appelé quand la session parle pour la première fois (ok) ou
// quand elle meurt sans avoir parlé (échec).
function settleReady(st, ok) {
  const waiters = st.readyWaiters;
  if (!waiters || !waiters.length) return;
  st.readyWaiters = [];
  for (const w of waiters) { try { w(ok); } catch (_) {} }
}

// Attend que la session ait produit son premier message. Une session reprise au démarrage met
// quelques secondes à parler ; refuser sur-le-champ transformait chaque redémarrage de hooked en mur
// d'erreurs rouges, alors qu'il suffisait d'attendre. On attend donc ICI, une seule fois, pour TOUS
// les appelants (UI web, MCP, API) — plutôt que d'apprendre à chacun à réessayer.
function whenReady(st) {
  if (st.sawMsg) return Promise.resolve(true);
  if (st.ended) return Promise.resolve(false);
  return new Promise((resolve) => {
    const waiters = st.readyWaiters || (st.readyWaiters = []);
    const timer = setTimeout(() => {
      st.readyWaiters = (st.readyWaiters || []).filter((w) => w !== entry);
      resolve(false);
    }, READY_TIMEOUT);
    const entry = (ok) => { clearTimeout(timer); resolve(ok); };
    waiters.push(entry);
  });
}

// Waits for the CLI of an entry that has been told to stop to be gone, so that a restart does not
// start the next one while this one still holds the session. Settled by readLoop's `finally` (the
// stream ends when the process has exited) and by failStartup. Entries with no stream to wait for
// (a driver's, one that never started, one created by an older version of this module still
// running in a dev server) get `fallbackMs` instead; a CLI that will not leave gets `capMs`.
function waitForExit(st, { capMs = 5000, fallbackMs = 250 } = {}) {
  if (st.exitSettled) return Promise.resolve();
  if (!st.q || !st.exitWaiters) return new Promise((r) => setTimeout(r, fallbackMs));
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, capMs);
    timer.unref?.();
    st.exitWaiters.push(() => { clearTimeout(timer); resolve(); });
  });
}
function settleExit(st) {
  st.exitSettled = true;
  const waiters = st.exitWaiters;
  if (!waiters || !waiters.length) return;
  st.exitWaiters = [];
  for (const w of waiters) { try { w(); } catch (_) {} }
}

// A launch waits for the session id; it must be released when the session dies, or the HTTP
// caller hangs until its own timeout.
function releaseLaunchWaiters(st) {
  if (st.onId) { const f = st.onId; st.onId = null; f(st); }
}

// Takes an entry out of the registry when it ends, and tells the viewers of its id that it did.
// The registry is keyed by session id and a restart puts a NEW entry under the id of the one it is
// replacing (restartSession aborts the old process and relaunches 250 ms later). The old entry's
// readLoop ends whenever its CLI has finished exiting, which after a real turn can be after that:
// cleaning up by id alone then dropped the restarted session, leaving a CLI running that hooked
// could neither drive nor see, and told its viewers it had ended. An entry that has been replaced
// has nothing left to clean: the id belongs to its successor. → whether the session left the registry.
function retireFromLive(st) {
  if (!st.id) return false;
  const current = live.get(st.id);
  if (current && current !== st) return false;
  emitAgent(st.id, () => streamSnapshot(st), true);
  live.delete(st.id);
  return true;
}

// Démolit une entrée qui n'a jamais réussi à démarrer. Même nettoyage que le `finally` de readLoop,
// mais applicable quand readLoop n'a rien à finir : sans ça l'entrée reste dans `live` avec
// ended:false et devient un trou noir — deliverReply y pousse des messages et répond OK.
function failStartup(st) {
  clearTimeout(st.watchdog);
  settleReady(st, false);
  try { st.input.close(); } catch (_) {}
  try { st.abort.abort(); } catch (_) {}
  st.ended = true;
  st.busy = false;
  st.activity = null;
  st.sdkState = 'idle';
  if (st.pendingAsk) { const r = st.pendingAsk.resolve; st.pendingAsk = null; try { r(null); } catch (_) {} }
  retireFromLive(st);
  pending.delete(st.launchKey);
  releaseLaunchWaiters(st);
  settleExit(st);
}

async function readLoop(st) {
  try {
    for await (const msg of st.q) {
      // The id comes from the FIRST message that carries one, not from `system/init`. A prompt
      // starting with a slash command delays that init until the command has been handled —
      // measured at 20s for `/code-review low` on an empty repo, past 6 minutes for
      // `/code-review <pr url>`. Until then the session had no id, so it was not in `live`: not
      // drivable, absent from the snapshot, and the launch request timed out while the CLI happily
      // worked on. The hook messages the SDK relays within a second of the spawn carry the same
      // session_id, so there is nothing to wait for.
      if (msg.session_id && !st.id) {
        st.id = msg.session_id;
        live.set(st.id, st);
        pending.delete(st.launchKey);
        if (st.onId) { const f = st.onId; st.onId = null; f(st); }
        emitExtensionEvent('session:start', { sessionId: st.id, project: st.cwd || null, provider: st.provider || null, driven: true });
      }
      if (!st.sawMsg) { st.sawMsg = true; clearTimeout(st.watchdog); settleReady(st, true); }
      const ownCompact = st.autoCompacting;
      if (msg.type === 'assistant' && (msg.message?.content || []).some((b) => b.type === 'tool_use')) st.turnToolIters++;
      trackClaudeTools(st, msg);
      const changed = applyMessage(st, msg);
      if (msg.type === 'system' && msg.subtype === 'local_command_output') syncModelFromCli(st);
      if (ownCompact && !st.autoCompacting) settleCompact(st);
      st.lastMsgAt = Date.now();
      if (isRequestStart(msg)) st.lastRequestAt = Date.now();
      // On ne pousse aux abonnés que quand l'état visible a bougé. Les deltas de texte passent par
      // la fenêtre de coalescence (FLUSH_MS) ; les transitions qui comptent pour l'UI — fin de tour,
      // attente d'une action — partent tout de suite, sinon la carte question s'afficherait avec
      // jusqu'à 60 ms de retard sur le reste.
      if (changed) {
        const immediate = msg.type === 'result'
          || (msg.type === 'system' && msg.subtype === 'session_state_changed');
        emitAgent(st.id, () => streamSnapshot(st), immediate);
      }
      // Status snapshot (context + rate limits): no statusline runs for an SDK session, so we ask
      // the Query ourselves. End of turn = immediately (that is when context moved most); mid-turn,
      // throttled. Fire-and-forget, cf. server/agent-status.js.
      if (msg.type === 'result' && st.closeAfterTurn) {
        try { setSessionMeta(st.id, { archived: true }); } catch (_) {}
        killSession(st.id, () => {});
      }
      if (msg.type === 'result') {
        refreshAgentStatus(st, true);
        emitExtensionEvent('turn:end', {
          sessionId: st.id, project: st.cwd || null, usage: msg.usage || null, engine: st.engine, toolIters: st.turnToolIters,
          waiting: !!st.pendingAsk, isError: !!msg.is_error, ephemeral: !!st.ephemeral, closing: !!st.closeAfterTurn, compact: !!ownCompact,
        });
        if (!ownCompact) {
          emitTurnEnd({
            id: st.id, cwd: st.cwd, engine: st.engine, toolIters: st.turnToolIters, waiting: !!st.pendingAsk,
            text: st.lastProse, isError: !!msg.is_error, ephemeral: st.ephemeral, closing: !!st.closeAfterTurn,
          });
        }
        st.turnToolIters = 0;
      }
      else if (msg.type === 'assistant' || (msg.type === 'system' && msg.subtype === 'init')) refreshAgentStatus(st);
    }
  } catch (e) {
    st.error = e && e.name === 'AbortError' ? null : String((e && e.message) || e);
  } finally {
    clearTimeout(st.watchdog);
    settleReady(st, false);
    st.ended = true;
    st.busy = false;
    st.activity = null;
    st.sdkState = 'idle';
    // Une attente non résolue (question/plan/permission) doit être libérée, sinon la promesse
    // `canUseTool` fuite et le sous-processus resterait bloqué à la sortie.
    if (st.pendingAsk) { const r = st.pendingAsk.resolve; st.pendingAsk = null; try { r(null); } catch (_) {} }
    settleCompact(st);
    releaseLaunchWaiters(st);
    if (retireFromLive(st)) emitExtensionEvent('session:end', { sessionId: st.id, reason: st.error ? 'error' : 'ended' });
    pending.delete(st.launchKey);
    settleExit(st);
  }
}

// Loop guard: a finished tool call. LOOP_LIMIT identical failures in a row interrupt the turn and
// mark the session stuck, until the user replies (a weak model can resend one broken script for
// minutes, at a turn's cost each time).
function noteToolResult(st, { name, sig, isError }) {
  const r = trackToolResult(st.loopGuard, { name, sig, isError });
  st.loopGuard = r.guard;
  if (!r.stuck || st.stuck || !st.id) return;
  st.stuck = { tool: name, count: r.guard.count, at: new Date().toISOString() };
  console.log(`[hooked] ${st.id}: ${name} failed ${r.guard.count} times in a row with the same input, interrupting`);
  interruptSession(st.id, () => {});
}

// The Claude stream: tool_use blocks in assistant messages, their tool_result in user messages.
function trackClaudeTools(st, msg) {
  const blocks = (msg.message && Array.isArray(msg.message.content)) ? msg.message.content : [];
  if (msg.type === 'assistant') {
    for (const b of blocks) if (b.type === 'tool_use' && b.id) st.toolSigs.set(b.id, { name: b.name, sig: toolSignature(b.name, b.input) });
  } else if (msg.type === 'user') {
    for (const b of blocks) {
      if (b.type !== 'tool_result' || !st.toolSigs.has(b.tool_use_id)) continue;
      const t = st.toolSigs.get(b.tool_use_id);
      st.toolSigs.delete(b.tool_use_id);
      noteToolResult(st, { ...t, isError: !!b.is_error });
    }
  }
}

// Persiste modèle/effort choisis au lancement : l'UI doit pouvoir les afficher même après la fin
// de la session (le registre, lui, ne survit pas au processus). The connection profile goes with
// them, and every record carries it: the map keeps the LAST record of a session, so one written
// without it would make a resume fall back to the default profile, i.e. to another account.
function persistLaunch(sessionId, model, effort, profile) {
  if (!sessionId) return;
  try {
    fs.appendFileSync(SESSION_LAUNCH_FILE, JSON.stringify({
      ts: new Date().toISOString(), session_id: sessionId, model: model || null, effort: effort || null,
      profile: profile || null,
    }) + '\n');
  } catch (_) {}
}

// map persistée session_id → { model, effort, profile }, rechargée par mtime/size (inchangée depuis tmux.js).
let sessionLaunchCache = { key: null, map: new Map() };
function sessionLaunchMap() {
  const stf = statSafe(SESSION_LAUNCH_FILE);
  if (!stf) return sessionLaunchCache.map;
  const key = stf.mtimeMs + ':' + stf.size;
  if (sessionLaunchCache.key === key) return sessionLaunchCache.map;
  const map = new Map();
  let data = '';
  try { data = fs.readFileSync(SESSION_LAUNCH_FILE, 'utf8'); } catch (_) { return sessionLaunchCache.map; }
  for (const line of data.split('\n')) {
    if (!line) continue;
    try { const j = JSON.parse(line); if (j.session_id) map.set(j.session_id, { model: j.model || null, effort: j.effort || null, profile: j.profile || null }); } catch (_) {}
  }
  sessionLaunchCache = { key, map };
  return map;
}

// modèle/effort d'une session : registre vivant en priorité (source de vérité immédiate), sinon la
// résolution persistée du lancement.
function resolveLaunchForSession(id) {
  if (!id) return null;
  const st = live.get(id);
  if (st && (st.launchModel || st.launchEffort)) return { model: st.launchModel || null, effort: st.launchEffort || null };
  return sessionLaunchMap().get(id) || null;
}

// The connection profile a session runs, or last ran, on: the live registry first, then what the
// launch persisted. null for a session that predates profiles, which means the default one.
function profileOfSession(id) {
  if (!id) return null;
  const st = live.get(id);
  if (st && st.profileId) return st.profileId;
  const rec = sessionLaunchMap().get(id);
  return (rec && rec.profile) || null;
}

// The profile of a new Claude session launched without one (MCP start_session, a side quest, a PR
// review): the account set for its working directory, else the account of the session it is
// launched from, else the one picked for new sessions in the settings. A server profile is neither
// inherited nor taken from the directory: such a launch names no model, and the CLI would ask the
// server for a Claude one. A default that is gone or has no account of its own falls back to the
// main account, as the new-session pickers do.
function profileForNewSession(parentId, dir) {
  const settings = readSettings();
  const dirId = profileForDir(settings.dirProfiles, dir);
  const forDir = dirId && findProfile(dirId);
  if (forDir && (forDir.configDir || forDir.id === DEFAULT_PROFILE_ID)) return forDir.id;
  const fromParent = parentId && profileOfSession(parentId);
  const parent = fromParent && findProfile(fromParent);
  if (parent && parent.kind === 'anthropic') return parent.id;
  const wanted = settings.defaultProfile;
  const p = wanted && findProfile(wanted);
  return p && p.configDir ? p.id : DEFAULT_PROFILE_ID;
}

const EPHEMERAL_NOTE = 'This is an ephemeral session. When the task is done and you are highly confident nothing is left '
  + 'for the user to check or decide, call the hooked MCP tool `archive_this_session` as your last action. '
  + 'If anything is uncertain or unfinished, do not call it.';

// Archives the calling session (identified by the launch key its MCP proxy carries) once its turn ends.
function closeAfterTurn(launchKey, cb) {
  const id = sessionIdForLaunchKey(launchKey);
  if (!id) return cb(err400('only a session driven by hooked can archive itself'));
  live.get(id).closeAfterTurn = true;
  cb(null, { sessionId: id });
}

// Callbacks a driver gets to report back into the registry (cf. docs/providers.md).
function driverCtx(st, done) {
  return {
    setLive: (sid, s) => {
      const first = !live.has(sid);
      const cur = s || st;
      live.set(sid, cur);
      pending.delete(st.launchKey);
      if (first) emitExtensionEvent('session:start', { sessionId: sid, project: cur.cwd || null, provider: cur.provider || null, driven: true });
    },
    persistLaunch: (sid, m, e) => persistLaunch(sid, m, e),
    done: (s) => { settleReady(s || st, true); done(s || st); },
    failStartup: () => failStartup(st),
    emit: (s2, now) => emitAgent((s2 || st).id, () => streamSnapshot(s2 || st), now),
    // hooked's MCP server ({ command, args, env }), for engines that can hand it to their agent.
    hookedMcp: () => hookedMcpServer(st.launchKey),
  };
}

// Model / effort check at launch: the engine's validator (given the session's connection profile),
// else a plain charset.
function badLaunchArg(engine, kind, v, ctx) {
  if (!v) return null;
  const check = engine && (kind === 'model' ? engine.validateModel : engine.validateEffort);
  if (typeof check === 'function') return check.call(engine, v, ctx);
  return /^[A-Za-z0-9._:/@+-]{1,160}$/.test(v) ? null : `invalid ${kind}: ${v}`;
}

// ── Claude driver (engine `claude`, cf. server/engines/claude.js) ───────────────────────────────
// The Agent SDK path: the CLI reads `st.input`, readLoop derives the live state from its stream.

// The first prompt is already in `st.input` (launchSession queues it for every engine).
function claudeStart(st, opts, ctx) {
  try {
    st.sdkLaunch = { env: opts.env, mcp: opts.mcp };
    st.q = query({
      prompt: st.input,
      options: sdkOptions({
        cwd: st.cwd, model: opts.model, effort: opts.effort, permissionMode: opts.permissionMode, resumeId: opts.resumeId,
        st, env: opts.env, mcp: opts.mcp, instructions: opts.instructions, plugins: opts.plugins,
      }),
    });
  } catch (e) {
    st.error = 'agent sdk query failed: ' + ((e && e.message) || e);
    ctx.failStartup(st);
    return;
  }
  // Chien de garde de DÉMARRAGE : un CLI qui ne produit aucun message n'a pas démarré. Sans ça
  // l'entrée reste dans `live` avec ended:false, readLoop attend un flux qui ne viendra jamais, et
  // deliverReply pousse dans une file que personne ne vide — l'envoi répond OK et le message est
  // perdu en silence. Cas réel : reprise au boot alors qu'un CLI orphelin d'un hooked précédent
  // tenait encore le verrou de la session. Ne surveille QUE le premier message : une session
  // saine, elle, peut rester silencieuse aussi longtemps qu'elle veut.
  st.watchdog = setTimeout(() => {
    if (st.sawMsg || st.ended) return;
    st.error = `session produced no output within ${INIT_TIMEOUT / 1000}s`;
    ctx.failStartup(st);
  }, INIT_TIMEOUT);
  st.watchdog.unref?.();
  readLoop(st);
}

// Drivable once the SDK Query exists (between the launch and the login env, it does not yet).
function claudeReady(st) { return !!st.q; }

// Each part is its own user message: the SDK queues them and Claude takes them in order.
function claudePrompt(st, text, { parts } = {}) {
  for (const p of parts || [text]) {
    if (!st.input.push(userMessage(p))) return Promise.reject(new Error('session input closed'));
  }
  return Promise.resolve();
}

function claudeCancel(st) { return st.q.interrupt(); }

// The core closes the input and aborts; this resolves once the CLI has let go of the session.
function claudeKill(st) { return waitForExit(st); }

function claudeSetMode(st, target) {
  return st.q.setPermissionMode(target).then(() => { st.permissionMode = target; });
}

// Two control requests. The confirm dialog the TUI shows for a model switch while the prompt cache
// is warm comes back as a HOLD: the PreModelSwitch hook (cf. decideModelSwitch) denies the switch
// and keeps the CLI's own figures. Resolves to { held } then, else null.
function claudeSetConfig(st, { model, effort, force = false }) {
  st.modelSwitch = { force: !!force, held: null };
  const held = () => (st.modelSwitch && st.modelSwitch.held) || null;
  const finish = () => { const h = held(); st.modelSwitch = null; return h ? { held: h } : null; };
  const switchModel = model
    ? st.q.setModel(model).then(() => { if (!held()) { st.model = model; st.launchModel = model; } })
    : Promise.resolve();
  return switchModel.then(() => {
    if (held()) return finish();
    const applyEffort = effort
      ? st.q.applyFlagSettings({ effortLevel: effort }).then(() => { st.effort = effort; st.launchEffort = effort; })
      : Promise.resolve();
    return applyEffort.then(finish);
  }).catch((e) => {
    // A denied switch may surface as a rejected control request: still a hold, not a failure.
    if (held()) return finish();
    st.modelSwitch = null;
    throw e;
  });
}

// `/compact` pushed into the input is a turn of its own; resolves once readLoop sees it end.
function claudeCompact(st) {
  if (!st.input.push(userMessage('/compact'))) return null;
  st.busy = true;
  return new Promise((resolve) => { st.compactDone = resolve; });
}
function settleCompact(st) {
  if (!st.compactDone) return;
  const f = st.compactDone;
  st.compactDone = null;
  f();
}

// Bash mode: hooked runs `!cmd` itself, and the output joins the context without a model turn
// (`shouldQuery: false`), as in the TUI. Streams the output through `onOutput`.
function claudeBash(st, command, { onOutput = null } = {}) {
  return captureCommand(st, command, onOutput).then((r) => {
    st.input.push({ ...userMessage(formatLocalCommand(command, r.code, r.output, r.truncated, st.cwd)), shouldQuery: false });
    return r;
  });
}

// The `pty` fence of a `!!cmd` terminal, kept in the context without a model turn.
function claudeRecordCommand(st, text) {
  st.input.push({ ...userMessage(text), shouldQuery: false });
  return Promise.resolve();
}

// The « / » commands as the CLI sees them — the only exhaustive source. The skills BUNDLED in the
// binary (/code-review, /simplify, /loop…) are neither on disk nor declared in a greppable form, so
// without this control request hooked's palette never offers them (see server/commands.js). The
// promise is cached: the palette asks on every keystroke, the control channel must not.
const SUPPORTED_COMMANDS_TTL = 30_000;
function claudeLiveCommands(st) {
  if (!st.q || typeof st.q.supportedCommands !== 'function') return null;
  const cached = st.commands;
  if (!cached || Date.now() - cached.at >= SUPPORTED_COMMANDS_TTL) {
    const p = st.q.supportedCommands().catch(() => { st.commands = null; return null; });
    st.commands = { at: Date.now(), p };
  }
  return st.commands.p;
}

// The tools the session sends to the model (built-in + MCP), with their token cost.
async function claudeToolCatalog(st) {
  const call = (fn) => (typeof fn === 'function' ? fn.call(st.q).catch(() => null) : Promise.resolve(null));
  const [ctx, servers] = await Promise.all([
    typeof st.q.getContextUsage === 'function' ? st.q.getContextUsage({ detail: 'summary' }).catch(() => null) : null,
    call(st.q.mcpServerStatus),
  ]);
  return { available: !!ctx, ...buildToolCatalog({ ctx, servers, initTools: st.initTools }) };
}

// Lance une session sur le driver de son engine. `resumeId` reprend une session existante. `worktree` (true or
// { base, branch }) only applies to a new session: hooked creates the git worktree first, then
// launches in it.
function launchSession(opts, cb) {
  // The tools a session gets are decided at its launch: wait for the extensions still loading.
  if (extensionsBooting()) return extensionsReady().then(() => launchSession(opts, cb), () => launchSession(opts, cb));
  const { resumeId, cwd, prompt, model, worktree, permissionMode, autoApprove, parentKey, groupWith, group, folder, incognito, ephemeral } = opts;
  let profileArg = opts.profile;
  let dir = cwd && typeof cwd === 'string' ? cwd : null;
  let id = null;
  if (resumeId) {
    if (!/^[A-Za-z0-9._-]+$/.test(resumeId)) return cb(err400('invalid session id'));
    const sess = scanAllSessions().find((s) => s.id === resumeId); // resume d'une session pi comprise
    if (!sess) return cb(err400('session not found'));
    dir = dir || sess.project;
    id = resumeId;
  }
  // No folder (nor resume): the default one (cf. workspaceDir), created on first use. A launch from
  // the dashboard, an MCP start_session or a macOS Quick Action can then send only a prompt.
  if (!dir) {
    dir = workspaceDir();
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { return cb(err400(`cannot create the default folder ${dir}: ${e.message}`)); }
  }
  const stDir = statSafe(dir);
  if (!stDir && id && !opts[RESTORED_WORKTREE]) {
    return restoreWorktree(dir).then(
      (r) => (r ? launchSession({ ...opts, [RESTORED_WORKTREE]: true }, cb) : cb(err400('invalid cwd: ' + dir))),
      (e) => cb(err400('could not recreate the worktree: ' + ((e && e.message) || e))),
    );
  }
  if (!stDir || !stDir.isDirectory()) return cb(err400('invalid cwd: ' + dir));

  // Provider: explicit, else the resumed session's (resuming a pi session without an explicit
  // provider used to launch `claude --resume` on a pi id), else the settings default.
  const provider = typeof opts.provider === 'string' && opts.provider
    ? opts.provider
    : ((id && scanAllSessions().find((s) => s.id === id)?.provider) || defaultProviderId());
  const pconf = getProvider(provider);
  const engine = pconf ? getEngine(pconf.engine) : null;
  // The connection profile (cf. server/profiles.js): which account or server the session talks to.
  // Resolved here, before a worktree is created for it, so a bad profile or model costs nothing. An
  // engine without the `profiles` capability has no such notion: asking for one there is a mistake.
  if (profileArg != null && typeof profileArg !== 'string') return cb(err400('invalid profile'));
  // A resumed session goes back to the profile it ran on unless the caller names another. Falling
  // back to the default one instead would send the transcript to a different account or server.
  const inherited = id && !profileArg ? profileOfSession(id) : null;
  if (inherited) profileArg = inherited;
  if (!id && !profileArg && capabilitiesOf(provider).profiles) {
    profileArg = profileForNewSession(sessionIdForLaunchKey(parentKey) || (typeof groupWith === 'string' && groupWith) || null, dir);
  }
  const profile = findProfile(profileArg);
  if (!profile) {
    return cb(err400(inherited
      ? `profile "${inherited}", the one this session ran on, is no longer configured`
      : 'unknown profile: ' + profileArg));
  }
  if (profile.id !== DEFAULT_PROFILE_ID && !capabilitiesOf(provider).profiles) {
    return cb(err400(`connection profiles do not apply to ${(pconf && pconf.label) || provider} sessions`));
  }
  // A resumed Claude session keeps its own effort unless the caller names one: the CLI does not
  // restore it (claude-code#66005), so leaving it out silently fell back to another level, and a
  // different effort also empties the prompt cache. Not on a compatible server, which has none.
  let effort = opts.effort;
  if (!effort && id && engine && engine.id === 'claude' && profile.kind !== 'compatible') effort = resolveLaunchForSession(id)?.effort || undefined;
  // Model / effort: the engine's grammar (Claude: a model of the profile's server; pi: `provider/id`
  // refs and thinking levels; an ACP agent: whatever it advertised).
  const argErr = badLaunchArg(engine, 'model', model, { profile }) || badLaunchArg(engine, 'effort', effort, { profile });
  if (argErr) return cb(err400(argErr));
  if (permissionMode && !LAUNCH_PERMISSION_MODES.includes(permissionMode)) return cb(err400('unknown permission mode: ' + permissionMode));
  // Unknown provider, switched off in the settings, engine missing, or agent not installed: a
  // clear refusal now rather than a spawn failing with ENOENT in the background.
  const launchErr = providerLaunchError(provider, { resume: !!id });
  if (launchErr) return cb(err400(launchErr));
  if (id && live.has(id)) return cb(err400('session already running'));
  if (worktree && !id) return launchInNewWorktree({ ...opts, cwd: dir }, cb);
  const wt = opts[MANAGED_WORKTREE] || null;

  const input = makeInputQueue();
  const st = {
    id: id || null,
    provider,                     // provider id (cf. server/providers.js)
    engine: engine.id,
    providerConfig: pconf,        // its resolved config: what drivers read
    launchKey: 'launch:' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    cwd: dir,
    input,
    abort: new AbortController(),
    profileId: profile.id,
    profileKind: profile.kind,   // a `compatible` server has no Anthropic prompt cache (cf. decideModelSwitch)
    launchModel: model || null,
    launchEffort: effort || null,
    model: model || null,
    effort: effort || null,
    permissionMode: permissionMode || 'default',
    worktree: wt ? wt.path : null,
    busy: false,
    sdkState: 'idle',
    activity: null,
    lastProse: null,
    followup: null,
    pendingAsk: null,
    // Auto-approbation des demandes de permission d'outil (cf. setAutoApprove). ACTIVÉE PAR DÉFAUT :
    // hooked est un dashboard qu'on regarde de loin, souvent depuis le téléphone — une session
    // plantée sur une carte « allow? » à chaque commande escaladée n'avance pas. Le mode de
    // permission reste, lui, celui demandé au lancement : c'est LUI qui décide ce qui escalade
    // (règles de l'utilisateur, classifieur du mode `auto`), pendant que ce drapeau décide si on te
    // pose la question quand ça escalade. Coupable par session depuis l'en-tête, et les questions
    // comme les plans continuent d'arriver dans tous les cas.
    autoApprove: autoApprove !== false,
    ended: false,
    error: null,
    sawMsg: false,   // le CLI a-t-il produit au moins un message ? (cf. chien de garde)
    watchdog: null,
    readyWaiters: [],   // appelants qui attendent ce premier message (cf. whenReady)
    exitWaiters: [],    // appelants qui attendent la fin du CLI (cf. waitForExit)
    exitSettled: false,
    startedAt: new Date().toISOString(),
    lastMsgAt: Date.now(),
    lastRequestAt: null,        // start of the last API request seen on the stream: the prompt-cache clock
    lastUsage: null,            // { contextTokens, ttl } of the last turn (cf. src/lib/promptCache.js)
    autoCompacting: false,      // the turn in flight is hooked's own /compact (cf. startAutoCompact)
    dropNextSuggestion: false,  // a suggestion computed after our /compact must not replace the real one
    modelSwitch: null,          // { force, held } around a setModel() we initiated (PreModelSwitch hook)
    toolSigs: new Map(),        // tool_use id → { name, sig }, until its result (cf. noteToolResult)
    loopGuard: null,            // the run of identical failing calls (src/lib/loopGuard.js)
    stuck: null,                // { tool, count, at } once the loop guard interrupted a turn
    ephemeral: ephemeral === true,
    turnToolIters: 0,           // assistant messages with a tool call in the turn in flight (cf. emitTurnEnd)
    sdkLaunch: null,            // { env, mcp } the CLI was spawned with, reused by sideFork()
  };
  // Enregistrés SYNCHRONEMENT (avant l'attente de l'env) : une reprise concurrente de la même
  // session doit être rejetée tout de suite, et la session doit être annulable pendant son démarrage.
  st.onToolResult = (info) => noteToolResult(st, info);
  pending.set(st.launchKey, st);
  if (id) live.set(id, st); // reprise : l'id est connu d'avance, la session est pilotable tout de suite
  // A resumed session's cache clock starts from its transcript: the last response stands for the
  // last request until this process sees one. Without it, auto-compact (registry only) would sit
  // blind after every hooked restart, exactly when the sessions were just resumed.
  if (id) seedCacheClock(st, id);

  // Le prompt initial est mis en file TOUT DE SUITE : le SDK bufferise l'entrée jusqu'à ce que le CLI
  // soit prêt. Plus d'attente de composer, plus de dialogue de confiance à accepter, plus de fenêtre
  // de détection de collage — tout ce que l'ancien launchSession devait contourner à l'écran.
  const seed = prompt && typeof prompt === 'string' ? prompt.trim() : '';
  // The note lives in the first message rather than the system prompt, so a resumed session still has it.
  // Busy from now, as deliverReply does: the CLI only reports the turn once it starts it.
  const fullSeed = ephemeral === true && !id && seed ? seed + '\n\n' + EPHEMERAL_NOTE : seed;
  if (seed) {
    input.push(userMessage(fullSeed));
    st.busy = true;
  }
  // End of a turn on a driver without its own loop (Claude's readLoop reports its turns itself): an
  // ephemeral session that called archive_this_session closes now.
  // A driver that knows more sets st.turnToolIters, st.turnError and st.turnNoop (no model turn
  // ran: an extension command settled), cleared here once reported.
  st.onTurnEnd = () => {
    if (st.id) {
      const toolIters = st.turnToolIters || 0;
      const isError = !!st.turnError;
      emitExtensionEvent('turn:end', {
        sessionId: st.id, project: st.cwd || null, usage: null, engine: st.engine, toolIters,
        waiting: !!st.pendingAsk, isError, ephemeral: !!st.ephemeral, closing: !!st.closeAfterTurn, compact: false,
        noop: !!st.turnNoop,
      });
      emitTurnEnd({
        id: st.id, cwd: st.cwd, engine: st.engine, toolIters, waiting: !!st.pendingAsk,
        text: st.turnNoop ? null : st.lastProse, isError, ephemeral: st.ephemeral, closing: !!st.closeAfterTurn,
      });
    }
    st.turnToolIters = 0;
    st.turnError = false;
    st.turnNoop = false;
    if (!st.closeAfterTurn || !st.id) return;
    try { setSessionMeta(st.id, { archived: true }); } catch (_) {}
    killSession(st.id, () => {});
  };

  // On attend l'environnement du shell de login (résolu une fois, déjà chaud en pratique) avant de
  // spawner : sans lui la session perdrait le PATH et les variables du profil (cf. loginEnv).
  loginEnv().then((loginEnvVars) => {
    if (st.abort.signal.aborted) return; // tuée pendant le démarrage
    // The profile's env goes over the login one. A reference that does not resolve (unset variable,
    // missing file) fails the launch: starting anyway would fall back to another account.
    const sessionEnv = sessionEnvFor(profile, loginEnvVars);
    if (sessionEnv.error) {
      st.error = sessionEnv.error;
      failStartup(st);
      return;
    }
    const env = sessionEnv.env;
    // MCP servers added by hooked: a reference that does not resolve refuses the launch, naming the
    // server, rather than starting without a server the user expects. Entries of mcp-common.json
    // that do not parse are skipped and reported, as in profiles.json.
    const injected = injectedMcpFor(profile, { env: loginEnvVars });
    if (injected.errors.length) { st.error = injected.errors.join('; '); failStartup(st); return; }
    for (const w of injected.warnings) console.log('[hooked] mcp-common.json: ' + w);
    // A profile with its own account: its dir has to exist, with the shared parts linked in.
    if (profile.configDir) {
      const prep = prepareAccountDir(profile);
      if (prep.error) { st.error = `profile "${profile.id}": ${prep.error}`; failStartup(st); return; }
    }
    // The engine's driver spawns and talks to the agent, on the SAME registry entry: the rest of
    // the dashboard (live state, questions, interrupts) does not depend on the engine.
    driverFor(st).start(st, {
      prompt: fullSeed, model, effort, permissionMode, resumeId: id, env, mcp: injected.servers, ...launchInputs(dir),
    }, driverCtx(st, done));
  });

  // Called once: a driver reports `done` itself, and a resumed session is also answered right away
  // below — the second call must not answer the HTTP caller twice.
  let answered = false;
  const done = (finalSt) => {
    if (answered) return;
    answered = true;
    clearTimeout(timer);
    st.onId = null;
    if (finalSt.error) return cb(Object.assign(new Error('agent sdk session failed: ' + finalSt.error), finalSt.authRequired ? { authRequired: true } : {}));
    if (!finalSt.id) return cb(new Error('agent sdk session ended before reporting its id'));
    persistLaunch(finalSt.id, model, effort, profile.id);
    // Launched from another driven session (MCP start_session), or from a group's « + » (groupWith):
    // the new session joins that group, unless the caller opted out (`group: false`). The parent
    // is still resolved in that case: incognito is inherited either way.
    const parentId = !id && (sessionIdForLaunchKey(parentKey) || (typeof groupWith === 'string' && groupWith));
    if (parentId && parentId !== finalSt.id && group !== false) { try { joinGroup(finalSt.id, parentId); } catch (_) {} }
    else if (!id && typeof folder === 'string' && folder) { try { moveToFolder(finalSt.id, folder); } catch (_) {} }
    // Incognito: asked for by the dashboard (the mode was on at launch), or inherited from the
    // session that spawned this one — a sub-session of a demo belongs to the demo, and without
    // the flag it would simply vanish from a dashboard filtering on it.
    try {
      if (!id && (incognito === true || (parentId && isIncognitoSession(parentId)))) {
        setSessionMeta(finalSt.id, { incognito: true });
      }
    } catch (_) {}
    try {
      fs.appendFileSync(LAUNCHES_FILE, JSON.stringify({
        ts: new Date().toISOString(), session_id: finalSt.id, cwd: finalSt.cwd, profile: profile.id,
        model: model || null, effort: effort || null, worktree: wt ? { path: wt.path, branch: wt.branch, base: wt.base } : false,
      }) + '\n');
    } catch (_) {}
    cb(null, {
      sessionId: finalSt.id,
      cwd: finalSt.cwd,
      resume: id,
      worktree: wt ? { path: wt.path, branch: wt.branch, base: wt.base } : false,
      link: '/session/' + encodeURIComponent(finalSt.id),
    });
  };

  let timer = null;
  if (st.id) {
    // Reprise : id connu, on rend la main sans attendre le `system/init`.
    persistLaunch(st.id, model, effort, profile.id);
    return done(st);
  }
  // Session neuve : on attend de connaître le session_id pour rendre le deep-link.
  let settled = false;
  timer = setTimeout(() => {
    if (settled || answered) return;
    settled = true;
    answered = true;
    st.onId = null;
    cb(new Error(`agent sdk session did not start within ${INIT_TIMEOUT / 1000}s`));
  }, INIT_TIMEOUT);
  const settle = (finalSt) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    done(finalSt);
  };
  st.onId = settle;
}

// A Symbol key, so a JSON body posted to /api/launch can never claim a worktree.
const MANAGED_WORKTREE = Symbol('managedWorktree');
const RESTORED_WORKTREE = Symbol('restoredWorktree');

// A worktree that never got its session is removed again: it holds nothing yet.
function launchInNewWorktree(opts, cb) {
  const spec = opts.worktree && typeof opts.worktree === 'object' ? opts.worktree : {};
  const seed = typeof opts.prompt === 'string' ? opts.prompt.trim() : '';
  createWorktree({ cwd: opts.cwd, base: spec.base, branch: spec.branch }).then((wt) => {
    launchSession({ ...opts, cwd: wt.path, worktree: null, [MANAGED_WORKTREE]: wt }, (err, info) => {
      if (err) {
        removeWorktree(wt.path, { force: true, forget: true }).catch(() => {});
        return cb(err);
      }
      try { attachWorktreeSession(wt.path, info.sessionId); } catch (_) {}
      if (wt.autoName && seed) {
        autoNameBranch(wt.path, seed).catch((e) => console.warn(`[hooked] worktree branch naming: ${e.message || e}`));
      }
      cb(null, info);
    });
  }, (e) => cb(err400((e && e.message) || String(e))));
}

// La session est-elle vivante dans CE processus ? (remplace tmuxAlive)
function agentAlive(id) {
  const st = id ? live.get(id) : null;
  return !!(st && !st.ended);
}

// Session pilotable : vivante ET dont le canal de contrôle existe. Entre le POST /api/launch et la
// résolution de l'env du shell de login, une session est déjà dans le registre sans canal — un
// interrupt/setMode à cet instant planterait. Le driver le dit (`ready(st)`), sinon le premier
// message (`st.sawMsg`). Les LECTURES d'état (agentBusy…) passent par agentSession.
function drivableSession(id) {
  const st = agentSession(id);
  if (!st) return null;
  const drv = driverFor(st);
  if (!drv) return null;
  return (typeof drv.ready === 'function' ? drv.ready(st) : st.sawMsg) ? st : null;
}

function agentSession(id) {
  const st = id ? live.get(id) : null;
  return st && !st.ended ? st : null;
}

// Ids des sessions vivantes (pour la vue globale des jobs de fond, notamment).
function liveSessionIds() {
  const out = [];
  for (const [id, st] of live) if (!st.ended) out.push(id);
  return out;
}

function liveSessionCwds() {
  const out = [];
  for (const st of [...live.values(), ...pending.values()]) if (!st.ended && st.cwd) out.push(st.cwd);
  return out;
}

// The « / » commands a driven session declared live (its driver's `liveCommands(st)`: Claude asks
// the CLI, an ACP agent sends available_commands_update). Any driven session answers when `id`
// names none: the « New session » screen has no session of its own to ask, and Claude's bundled
// skills come from the binary — the same for every session. `cwd` is returned with the list so the
// caller can tell those apart from what that particular directory contributes. Null when nothing is
// driven or the request fails — the palette then falls back to the engine's static list.
function commandsSource(id, provider) {
  // `provider` restreint la recherche aux sessions pilotées de ce provider : sans filtre, une
  // session Claude pilotée répondrait à la place d'une session Pi et polluerait la liste « / ».
  const ok = (st) => st && (!provider || st.provider === provider);
  const st = drivableSession(id);
  if (ok(st)) return st;
  for (const sid of liveSessionIds()) {
    const alt = drivableSession(sid);
    if (ok(alt)) return alt;
  }
  return null;
}
function agentSupportedCommands(id, provider) {
  const st = commandsSource(id, provider);
  if (!st) return Promise.resolve(null);
  const drv = driverFor(st);
  const cwd = st.cwd || null;
  const cmds = typeof drv.liveCommands === 'function' ? drv.liveCommands(st) : null;
  return Promise.resolve(cmds).then((commands) => (commands ? { commands, cwd } : null));
}

// The tools a driven session sends to the model (built-in + MCP), for the Settings viewer: its
// driver's `toolCatalog(st)`, else an empty one. `id` picks the session; without one (or for a
// session that is not driven), any driven session answers, as for the « / » commands. `sessions`
// lists every drivable session so the UI can switch. Null when nothing is driven.
async function agentToolCatalog(id) {
  const st = commandsSource(id);
  const sessions = liveSessionIds().filter((sid) => drivableSession(sid))
    .map((sid) => ({ id: sid, cwd: live.get(sid).cwd || null, model: live.get(sid).model || null, provider: live.get(sid).provider || defaultProviderId() }));
  if (!st) return { session: null, sessions, builtin: [], mcp: [], totals: null };
  const drv = driverFor(st);
  const catalog = (typeof drv.toolCatalog === 'function' ? await drv.toolCatalog(st) : null)
    || { available: false, builtin: [], mcp: [], totals: null };
  const sessionId = [...live].find(([, v]) => v === st)?.[0] || null;
  return {
    session: { id: sessionId, cwd: st.cwd || null, model: st.model || null, provider: st.provider || null },
    sessions,
    ...catalog,
  };
}

// ── Lectures d'état (ex-lectures de pane) ────────────────────────────────────────────────────────
function agentBusy(id) { const st = agentSession(id); return st ? !!st.busy : null; }
function agentActivity(id) { const st = agentSession(id); return st ? st.activity : null; }
function agentFollowup(id) { const st = agentSession(id); return st ? st.followup : null; }
function agentLastProse(id) { const st = agentSession(id); return st ? st.lastProse : null; }
function agentMode(id) { const st = agentSession(id); return st ? st.permissionMode : null; }
function agentAutoApprove(id) { const st = agentSession(id); return st ? !!st.autoApprove : false; }
// Attente en cours, sous une forme sérialisable (sans le resolver).
function agentPendingAsk(id) {
  const st = agentSession(id);
  if (!st || !st.pendingAsk) return null;
  const a = st.pendingAsk;
  // A driver's permission request (ACP…) carries no card of its own: it gets the same 3-option
  // question as the Claude path (the option order is the contract answerPendingSelection reads).
  const agentLabel = (st.providerConfig && st.providerConfig.label) || 'The agent';
  const questions = a.questions
    || (a.kind === 'permission' ? permissionQuestion(a.toolName || 'a tool', null, agentLabel) : null);
  return {
    kind: a.kind, id: a.id, toolName: a.toolName || null,
    questions, plan: a.plan || null, input: a.input || null,
    reason: a.reason || null, askRule: a.askRule || null,
    pr: a.pr || null,
  };
}

// ── Réponses & pilotage ──────────────────────────────────────────────────────────────────────────

// Envoie un message dans la session. `text` peut être un tableau (une entrée par question d'un
// ancien AskUserQuestion multi-écrans) : on pousse chaque entrée comme un message distinct, le SDK
// les met en file et Claude les traite dans l'ordre.
// ── Mode bash du composer (`!commande`) ──────────────────────────────────────────────────────────
// Dans le TUI de Claude Code, un « ! » en tête de saisie bascule en mode bash : la commande est
// exécutée localement et sa sortie rejoint le contexte, sans faire répondre le modèle. Du temps de
// tmux, hooked héritait de ce comportement gratuitement — le texte était tapé dans le TUI, qui s'en
// chargeait. En entrée stream-json le CLI ne l'interprète plus (mesuré : `!echo x` part au modèle
// comme du texte ordinaire), donc hooked doit le faire lui-même.
const LOCAL_CMD_TIMEOUT = 120000;   // garde-fou : une commande qui pend ne doit pas retenir la requête
const LOCAL_CMD_MAX_OUTPUT = 60000; // borne la sortie injectée dans le contexte (un `find /` déborderait)

// Extrait la commande d'une saisie en mode bash, ou null si ce n'en est pas une. Pur/testable.
// Strict : un « ! » de tête suivi d'au moins un caractère non blanc. Un texte qui commence par
// « !! » ou « ! » seul n'en est pas une — on n'attrape pas une exclamation de prose par erreur.
// Mode bash du composer. Deux formes, une seule différence : le TTY.
//   `!cmd`  → capture (spawn, sortie relevée puis rendue en bloc `console`) ;
//   `!!cmd` → PTY interactif rendu dans le fil, pour tout ce qui EXIGE un terminal — un mot de
//             passe, une confirmation, `claude mcp login` qui refuse de s'authentifier sans stdin
//             sur un terminal, un pager, un TUI.
// Renvoie { command, interactive } ou null. `!!` valait « null » avant (rappel d'historique shell) ;
// personne ne s'en servait à travers hooked, et le sens gagné vaut mieux que la compatibilité perdue.
function parseBangCommand(text) {
  if (typeof text !== 'string') return null;
  const m = text.match(/^(!!?)\s*(\S[\s\S]*)$/);
  if (!m) return null;
  const cmd = m[2].trim();
  if (!cmd || cmd.startsWith('!')) return null;   // `!!!` etc. : pas une commande
  return { command: cmd, interactive: m[1] === '!!' };
}

// `!!commande` : ouvre un PTY sur le dossier de la session et y écrit la commande. Le shell reste
// interactif après coup — on peut répondre à un prompt, faire Ctrl-C, enchaîner une autre commande.
// Resolves to the terminal info; the caller records the `pty` fence where its session keeps context.
function openInlineCommand(st, id, command) {
  // Import PARESSEUX : terminal.js importe loginEnv/err400 d'ici, un import statique ferait un cycle.
  // Effet de bord utile : node-pty reste hors du chemin de démarrage tant qu'on n'ouvre aucun PTY.
  return import('./terminal.js').then(({ openTerminal, writeTerminal }) => new Promise((resolve, reject) => {
    openTerminal({ cwd: st.cwd, sessionId: id, inline: true }, (err, info) => {
      if (err) return reject(err);
      // Écrite DANS le PTY, pas passée en argv : c'est ce qui laisse la main à l'utilisateur ensuite.
      // Vérifié : pas besoin d'attendre le prompt, le tampon du tty met la frappe en file et zsh la
      // lit après son init (mesuré, écriture immédiate et à 800 ms donnent le même résultat).
      writeTerminal(info.id, command + '\n', () => {});
      resolve(info);
    });
  }), (e) => { throw new Error('failed to open an interactive terminal: ' + ((e && e.message) || e)); });
}

// Exécute la commande dans le dossier de la session, avec l'environnement du shell de login (le même
// que la session elle-même, cf. loginEnv) — sinon `mise`, `kubectl` ou `gh` seraient introuvables.
// `sh -c` est volontaire : l'utilisateur A ÉCRIT une ligne de shell, on veut ses pipes et ses
// redirections. Ce n'est pas une surface d'injection — c'est la saisie de l'utilisateur, sur une
// interface liée à localhost, dans une session qui peut déjà tout faire.
// `onOutput` receives the output as it is produced (ANSI stripped). Resolves to
// { code, output, truncated } once the command has exited.
function captureCommand(st, command, onOutput = null) {
  return loginEnv().catch((e) => {
    throw new Error('failed to resolve the login environment: ' + ((e && e.message) || e));
  }).then((env) => new Promise((resolve, reject) => {
    let out = '';
    let done = false;
    const child = spawn(process.env.SHELL || '/bin/sh', ['-c', command], {
      cwd: st.cwd,
      env: { ...withoutServerEnv(process.env), ...env },
    });
    const timer = setTimeout(() => { if (!done) { try { child.kill('SIGKILL'); } catch (_) {} } }, LOCAL_CMD_TIMEOUT);
    const grab = (chunk) => {
      if (out.length < LOCAL_CMD_MAX_OUTPUT) out += chunk;
      if (onOutput) onOutput(stripAnsi(chunk));
    };
    // Decoded per stream: a multi-byte character split across two chunks stays whole.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', grab);
    child.stderr.on('data', grab);   // fusionnés : c'est ce qu'on lit dans un terminal
    child.on('error', (e) => {
      if (done) return;
      done = true; clearTimeout(timer);
      reject(new Error('failed to run the command: ' + (e.message || e)));
    });
    child.on('close', (code) => {
      if (done) return;
      done = true; clearTimeout(timer);
      const truncated = out.length > LOCAL_CMD_MAX_OUTPUT;
      resolve({ code, output: truncated ? out.slice(0, LOCAL_CMD_MAX_OUTPUT) : out, truncated });
    });
  }));
}

// Bash mode of the composer, on every engine. The command never goes to the model as text. Three
// cases, through optional driver methods:
//   `!cmd`            → drv.bash(st, command, { onOutput }): the output joins the context without
//                        starting a turn (Claude: hooked runs it; pi: its own `bash` RPC command);
//   `!cmd` + respond  → the Run button: hooked runs it (live log), and the output is the prompt;
//   `!!cmd`           → a PTY in the session's folder, its fence kept by drv.recordCommand(st, text).
// `onOutput` receives the output as it is produced (ANSI stripped) when the driver streams it, else
// in one piece at the end; the callback only fires once the command has exited.
function runDriverCommand(st, id, drv, bang, cb, { respond = false, onOutput = null } = {}) {
  const { command, interactive } = bang;
  if (interactive) {
    if (!drv.recordCommand) return cb(err400(`interactive commands are not supported by ${st.provider} sessions`));
    return openInlineCommand(st, id, command)
      .then((info) => drv.recordCommand(st, formatInteractiveCommand(command, info.id, st.cwd)).then(() => info))
      .then((info) => cb(null, { sessionId: id, interactiveCommand: { command, terminalId: info.id, cwd: st.cwd } }), cb);
  }
  const startedAt = Date.now();
  const report = ({ code, output, truncated }) => cb(null, {
    sessionId: id,
    localCommand: { command, code, output, truncated, durationMs: Date.now() - startedAt, cwd: st.cwd },
  });
  if (respond) {
    // Claude asked for that output: it goes as the prompt.
    return captureCommand(st, command, onOutput).then((r) => {
      markReplied(st);
      drv.prompt(st, formatLocalCommand(command, r.code, r.output, r.truncated, st.cwd))
        .catch((e) => { st.error = `${st.provider} prompt failed: ` + ((e && e.message) || e); });
      report(r);
    }, cb);
  }
  let streamed = false;
  const live = onOutput ? (t) => { streamed = true; onOutput(t); } : null;
  drv.bash(st, command, { onOutput: live }).then((r) => {
    if (onOutput && r.output && !streamed) onOutput(stripAnsi(r.output));
    report(r);
  }, cb);
}

// Une session qui n'a pas encore produit son premier message n'est pas prête : y pousser un texte le
// mettrait dans une file que personne ne vide, en répondant OK (cf. le chien de garde de démarrage).
// Mais refuser SÈCHEMENT était trop brutal — juste après un redémarrage, les sessions reprises
// mettent quelques secondes à parler et tout envoi se soldait par une erreur rouge. On attend donc
// qu'elle soit prête, et on ne refuse que si elle ne l'est jamais devenue.
function deliverReply(id, text, cb, opts = {}) {
  const st = agentSession(id);
  if (!st) return cb(err400('no live agent session for this id'));
  if (st.sawMsg) return pushReply(st, id, text, cb, opts);
  whenReady(st).then((ready) => {
    if (!ready) {
      // Remonte la cause quand le démarrage a échoué (ex. pi: pas de sign-in Mistral, modèle inconnu…)
      const cur0 = agentSession(id);
      const reason = cur0 && cur0.error ? ` (${cur0.error})` : '';
      return cb(err400('session never finished starting' + reason + ' — use Restart'));
    }
    // la session a pu disparaître pendant l'attente
    const cur = agentSession(id);
    if (!cur) return cb(err400('no live agent session for this id'));
    pushReply(cur, id, text, cb, opts);
  });
}

function markReplied(st) {
  st.busy = true;
  st.stuck = null; // the user stepped in: the loop guard starts over
  st.loopGuard = null;
  st.followup = null; // la suggestion précédente n'a plus de sens
  st.dropNextSuggestion = false; // a real turn: its suggestion is wanted again
}

function pushReply(st, id, text, cb, { respond = false, onOutput = null } = {}) {
  const parts = (Array.isArray(text) ? text : [text])
    .map((s) => (typeof s === 'string' ? s.trim() : ''))
    .filter(Boolean);
  if (!parts.length) return cb(err400('text required'));
  // A line an extension handles itself (`/later …`, cf. server/sessionSchedules.js).
  if (parts.length === 1 && parts[0].startsWith('/')) {
    let handled;
    try { handled = extensionCommand(id, parts[0]); } catch (e) { return cb(e.code === 400 ? err400(e.message) : e); }
    if (handled != null) return cb(null, { sessionId: id, sent: 0, ...handled });
  }
  const drv = driverFor(st);
  // Bash mode stays hooked's on every engine that can keep the output: `!cmd` must never reach the
  // model as prose. Only on a SINGLE entry — several are a queue of messages, not a command.
  const bang = parts.length === 1 && drv.bash ? parseBangCommand(parts[0]) : null;
  if (bang) return runDriverCommand(st, id, drv, bang, cb, { respond, onOutput });
  // Fire and forget: the live state arrives through the driver's own events. `parts` lets a driver
  // keep several messages apart (Claude: one user message each).
  markReplied(st);
  drv.prompt(st, parts.join('\n'), { parts }).catch((e) => { st.error = `${st.provider} prompt failed: ` + ((e && e.message) || e); });
  cb(null, { sessionId: id, sent: parts.length });
}

// The pure part of answering an AskUserQuestion: the `answers` map (question text → answer
// string) built from the per-question selections `[{ multi, indices, other? }]`. Multi-select
// answers are comma-joined labels (the format the tool expects). `other` is the TUI's write-in
// choice — free text: on a single-choice question it IS the answer (it beats a stale tick, the
// user explicitly typed over it); on a multi-select it joins the ticked labels. Exported for
// tests.
function questionAnswers(questions, selections) {
  const answers = {};
  selections.forEach((sel, i) => {
    const q = questions[i];
    if (!q) return;
    const idx = (Array.isArray(sel && sel.indices) ? sel.indices : [])
      .filter((n) => Number.isInteger(n) && n >= 0 && n < (q.options || []).length)
      .sort((a, b) => a - b);
    const labels = idx.map((n) => q.options[n].label);
    const other = typeof (sel && sel.other) === 'string' ? sel.other.trim() : '';
    if (!labels.length && !other) return;
    answers[q.question] = sel && sel.multi
      ? [...labels, ...(other ? [other] : [])].join(', ')
      : (other || labels[0]);
  });
  return answers;
}

// Résout la réponse à un AskUserQuestion. `selections` = [{ multi, indices, other? }] dans l'ordre
// des questions ; `note` = commentaire libre optionnel, envoyé en message de suivi.
//
// Plus de navigation clavier (↓/Entrée/→) ni de délais anti-coalescence d'ink : on remet l'input du
// tool_use à Claude avec le champ `answers` que la couche permission remplit normalement.
function answerQuestion(id, selections, note, cb) {
  if (typeof note === 'function') { cb = note; note = ''; }
  const st = agentSession(id);
  if (!st) return cb(err400('no live agent session for this id'));
  const ask = st.pendingAsk;
  if (!ask || ask.kind !== 'question') return cb(err400('no question awaiting an answer for this session'));
  if (!Array.isArray(selections) || !selections.length) return cb(err400('selections required'));

  const answers = questionAnswers(ask.questions || [], selections);
  if (!Object.keys(answers).length) return cb(err400('empty selections'));

  const n = typeof note === 'string' ? note.trim() : '';
  const drv = driverFor(st);
  if (typeof drv.answerQuestion === 'function') drv.answerQuestion(st, ask, { selections, answers });
  else ask.resolve({ behavior: 'allow', selections, answers });
  if (n) drv.prompt(st, n).catch(() => {}); // la note part comme message de suivi
  cb(null, { sessionId: id, answers });
}

// Réponse en TEXTE LIBRE à une question en attente : l'utilisateur a rejeté les options proposées.
// On la passe comme valeur de réponse pour la première question — l'ancien chemin devait envoyer
// Échap pour fermer le widget puis taper le texte, parce qu'un widget de sélection avale les
// caractères tapés ; ici le champ `answers` accepte n'importe quelle chaîne.
function answerQuestionFreeText(id, text, cb) {
  const st = agentSession(id);
  if (!st) return cb(err400('no live agent session for this id'));
  const ask = st.pendingAsk;
  const answer = (Array.isArray(text) ? text.join('\n') : String(text || '')).trim();
  if (!answer) return cb(err400('text required'));
  if (!ask || ask.kind !== 'question') {
    // Plus de question en attente (déjà résolue entre-temps) → message normal.
    return deliverReply(id, answer, cb);
  }
  ask.resolve({ behavior: 'allow', freeTextAnswer: answer });
  cb(null, { sessionId: id, freeText: true });
}

// Actions possibles sur un plan ExitPlanMode en attente (mêmes noms qu'avant, pour ne rien casser
// côté UI). `approve*` autorise la sortie du mode plan et pousse le mode de permission cible ;
// `keep*` refuse : Claude reste en mode plan et reçoit le feedback comme raison du refus.
const PLAN_ACTIONS = ['approve', 'approve-auto', 'keep', 'keep-feedback'];
function answerPlan(id, action, feedback, cb) {
  if (typeof feedback === 'function') { cb = feedback; feedback = ''; }
  const st = drivableSession(id);
  if (!st) return cb(err400('session not driving yet (still starting?) or not live'));
  if (!PLAN_ACTIONS.includes(action)) return cb(err400('unknown action: ' + action));
  const fb = typeof feedback === 'string' ? feedback.trim() : '';
  if (action === 'keep-feedback' && !fb) return cb(err400('feedback required'));
  const ask = st.pendingAsk;
  if (!ask || ask.kind !== 'plan') return cb(err400('no plan awaiting approval for this session'));
  // The ask applies the action: approving pins the requested run mode (the TUI's « Yes, auto-accept
  // edits » / « Yes, and use auto mode »), keeping sends the feedback as the refusal the agent reads.
  const target = action === 'approve-auto' ? 'auto' : action === 'approve' ? 'acceptEdits' : null;
  ask.resolve({ behavior: target ? 'allow' : 'deny', action, feedback: fb });
  if (target) st.permissionMode = target;
  cb(null, { sessionId: id, action, ...(target ? { mode: target } : {}) });
}

// Répond à une demande de permission d'outil (le 3ᵉ type d'attente). `choice` : 'allow' |
// 'allow-always' | 'deny'. Répondable depuis le web, ce qui n'était possible avant que dans le TUI.
function answerPermission(id, choice, message, cb) {
  if (typeof message === 'function') { cb = message; message = ''; }
  const st = agentSession(id);
  if (!st) return cb(err400('no live agent session for this id'));
  const ask = st.pendingAsk;
  if (!ask || ask.kind !== 'permission') return cb(err400('no permission request awaiting an answer'));
  // The ask translates { behavior, allowAlways } into its protocol (Claude's rules, ACP option ids…).
  if (choice === 'deny') {
    ask.resolve({ behavior: 'deny', message: (typeof message === 'string' && message.trim()) || 'Denied from the hooked dashboard.' });
    return cb(null, { sessionId: id, choice });
  }
  if (choice === 'allow-always') {
    ask.resolve({ behavior: 'allow', allowAlways: true });
    return cb(null, { sessionId: id, choice });
  }
  if (choice !== 'allow') return cb(err400('unknown choice: ' + choice));
  ask.resolve({ behavior: 'allow' });
  cb(null, { sessionId: id, choice });
}

// Aiguillage d'une réponse par SÉLECTION vers la bonne attente : question, plan ou permission.
// L'UI web n'a qu'un seul chemin de réponse (le composant Question) ; c'est ici qu'on démultiplexe.
function answerPendingSelection(id, selections, note, cb) {
  const st = agentSession(id);
  if (!st) return cb(err400('no live agent session for this id'));
  const ask = st.pendingAsk;
  if (!ask) return cb(err400('nothing awaiting an answer for this session'));
  if (ask.kind === 'question') return answerQuestion(id, selections, note, cb);
  if (ask.kind === 'permission') {
    const first = Array.isArray(selections) ? selections[0] : null;
    const i = first && Array.isArray(first.indices) ? first.indices[0] : -1;
    const choice = i === 0 ? 'allow' : i === 1 ? 'allow-always' : i === 2 ? 'deny' : null;
    if (!choice) return cb(err400('invalid permission selection'));
    return answerPermission(id, choice, note, cb);
  }
  if (ask.kind === 'pr') {
    // Same order as the card: Open / Draft / Deny. Title and body stay as asked; edits go
    // through /api/pr-approval.
    const first = Array.isArray(selections) ? selections[0] : null;
    const i = first && Array.isArray(first.indices) ? first.indices[0] : -1;
    const decision = ['open', 'draft', 'denied'][i];
    if (!decision) return cb(err400('invalid pull request selection'));
    ask.resolve({ decision, note: typeof note === 'string' ? note.trim() : '' });
    return cb(null, { sessionId: id, decision });
  }
  return cb(err400('the pending item is a plan: use /api/plan'));
}

// Interrompt Claude (Échap dans le TUI). Le SDK n'a pas le problème de « prompt réinjecté dans la
// saisie » que l'ancien code devait nettoyer avec deux Échap : la file d'entrée est la nôtre.
function interruptSession(id, cb) {
  const st = drivableSession(id);
  if (!st) return cb(err400('no live agent session for this id'));
  emitInterrupt(id);
  // Une attente en cours est annulée : la laisser bloquée après un interrupt figerait la session.
  if (st.pendingAsk) {
    const r = st.pendingAsk.resolve;
    st.pendingAsk = null;
    try { r({ behavior: 'deny', message: 'Interrupted from the hooked dashboard.' }); } catch (_) {}
  }
  // A driver's cancel may resolve to a receipt (Claude: the SDK's).
  const drv = driverFor(st);
  Promise.resolve(drv.cancel(st)).then((receipt) => {
    st.busy = false;
    st.activity = null;
    cb(null, { sessionId: id, receipt: receipt || null });
  }).catch((e) => cb(new Error('interrupt failed: ' + ((e && e.message) || e))));
}

// Active / coupe l'auto-approbation des outils pour une session. C'est l'interrupteur « je veux
// travailler en continu » : les demandes de permission cessent, les questions et les plans
// continuent d'arriver. Volontairement porté par la SESSION (pas un réglage global) : c'est une
// décision de confiance qui vaut pour ce chantier-là.
//
// Si une demande de permission est DÉJÀ en attente au moment où on l'active, on la débloque tout de
// suite — sinon l'utilisateur active l'auto et reste quand même planté sur la carte affichée.
function setAutoApprove(id, on, cb) {
  const st = agentSession(id);
  if (!st) return cb(err400('no live agent session for this id'));
  st.autoApprove = !!on;
  // A driver whose agent decides on its own side (hooked's pi package) is told too.
  const drv = driverFor(st);
  if (typeof drv.setAutoApprove === 'function') drv.setAutoApprove(st, st.autoApprove);
  if (st.autoApprove && st.pendingAsk && st.pendingAsk.kind === 'permission') {
    const r = st.pendingAsk.resolve;
    st.pendingAsk = null;
    try { r({ behavior: 'allow' }); } catch (_) {}
    st.sdkState = 'running';
    st.busy = true;
  }
  cb(null, { sessionId: id, autoApprove: st.autoApprove });
}

// Change le mode de permission. Plus de boucle fermée Maj+Tab + relecture du footer : un appel.
function setMode(id, target, cb) {
  const st = drivableSession(id);
  if (!st) return cb(err400('no live agent session for this id'));
  if (!PERMISSION_MODES.includes(target)) return cb(err400('unknown mode: ' + target));
  const drv = driverFor(st);
  if (typeof drv.setMode !== 'function') return cb(err400(`${st.provider} sessions have no permission modes`));
  Promise.resolve(drv.setMode(st, target))
    .then(() => cb(null, { sessionId: id, mode: target }))
    .catch((e) => cb(new Error('set_mode failed: ' + ((e && e.message) || e))));
}

// A `/model` typed in the session is handled by the CLI itself: hooked only sees its output, and
// would keep showing (and relaunching with) the launch model. So after any local command the CLI
// is asked which model it now runs on. Skipped while a switch of hooked's own is in flight.
function syncModelFromCli(st) {
  if (!st.q || typeof st.q.getContextUsage !== 'function' || st.modelSwitch) return;
  st.q.getContextUsage().then((ctx) => {
    const model = ctx && ctx.model;
    if (!model || model === st.model || st.ended) return;
    st.model = model;
    st.launchModel = model;
    persistLaunch(st.id, model, (sessionLaunchMap().get(st.id) || {}).effort || null, st.profileId);
    emitAgent(st.id, () => streamSnapshot(st), true);
  }).catch(() => {});
}

// Change modèle et/ou effort, validés par le moteur (Claude : contre le profil de la session). The
// driver may HOLD the switch instead (Claude, while the prompt cache is warm, cf. claudeSetConfig):
// the caller gets `{ held: true, cacheImpact }` and confirms by calling again with `force`.
function setModelEffort(id, { model, effort, force = false } = {}, cb) {
  const st = drivableSession(id);
  if (!st) return cb(err400('no live agent session for this id'));
  const drv = driverFor(st);
  const engine = (st.engine && getEngine(st.engine)) || engineForSession(st);
  // Against the session's own profile: a local server's model ids are not Claude family names.
  const vctx = { profile: findProfile(st.profileId), profileId: st.profileId };
  const argErr = badLaunchArg(engine, 'model', model, vctx) || badLaunchArg(engine, 'effort', effort, vctx);
  if (argErr) return cb(err400(argErr));
  if (!model && !effort) return cb(err400('model or effort required'));
  if (typeof drv.setConfig !== 'function') return cb(err400(`${st.provider} sessions cannot switch model or effort`));
  Promise.resolve(drv.setConfig(st, { model: model || null, effort: effort || null, force: !!force }))
    .then((r) => {
      if (r && r.held) return cb(null, { sessionId: id, held: true, cacheImpact: r.held });
      const prev = sessionLaunchMap().get(id) || {};
      persistLaunch(id, model || prev.model || null, effort || prev.effort || null, st.profileId);
      cb(null, { sessionId: id, model: model || null, effort: effort || null });
    })
    .catch((e) => cb(new Error('model/effort change failed: ' + ((e && e.message) || e))));
}

function sessCwd(id) {
  try { return scanAllSessions().find((s) => s.id === id)?.project || process.cwd(); } catch (_) { return process.cwd(); }
}

// Fork through the session's engine: its driver's `fork(id, opts, ctx)` writes the branch (Claude:
// a copy of the transcript up to the message; pi: a throwaway RPC process) and resolves to
// `{ sessionId, cwd, …, launch?, discard? }`. The branch is then resumed as a driven session, with
// the prompt; `launch` adds launch options (model, profile), `discard()` removes a branch that did
// not start.
function forkDriven(id, opts, cb) {
  const src = scanAllSessions().find((s) => s.id === id);
  const pconf = src ? getProvider(src.provider) : null;
  const engine = pconf ? getEngine(pconf.engine) : null;
  if (!engine || !engine.driver || typeof engine.driver.fork !== 'function') {
    return cb(err400(`${(src && src.provider) || 'this'} sessions cannot be forked`));
  }
  Promise.resolve().then(() => engine.driver.fork(id, { ...opts, providerConfig: pconf, source: src }, {
    setLive: (st) => { live.set(st.id, st); },
    // The source's live entry, for a driver that forks on the running agent.
    liveSession: (sid) => agentSession(sid),
    persistLaunch: (sid, m, e) => persistLaunch(sid, m, e),
    emit: (st, now) => emitAgent(st.id, () => streamSnapshot(st), now),
    profileOf: profileOfSession,
  })).then((forked) => {
    const { launch = {}, discard, ...info } = forked;
    launchSession({
      resumeId: info.sessionId, cwd: info.cwd || sessCwd(id), prompt: opts.prompt, model: opts.model, effort: opts.effort,
      permissionMode: opts.permissionMode, provider: src.provider, ...launch,
    }, (err, li) => {
      if (err) {
        if (typeof discard === 'function') { try { discard(); } catch (_) {} }
        return cb(err);
      }
      cb(null, { ...info, ...li, forkedFrom: id });
    });
  }).catch((e) => cb(e && e.code === 400 ? e : err400(`${src.provider} fork failed: ` + ((e && e.message) || e))));
}

// Stoppe la session : on ferme la file d'entrée puis on avorte. La boucle de lecture nettoie.
function killSession(id, cb) {
  const st = agentSession(id);
  if (!st) return cb(err400('no live agent session for this id'));
  const drv = driverFor(st);
  drv.kill(st);
  st.input.close();
  st.abort.abort();
  st.ended = true;
  live.delete(id);
  // A driver with its own stream loop (Claude's readLoop) reports the end itself.
  if (!drv.reportsEnd) emitExtensionEvent('session:end', { sessionId: id, reason: 'killed' });
  cb(null, { sessionId: id });
}

// Redémarre une session pour qu'elle reparte sur la version claude installée : on termine le
// process courant, puis on relance en reprise. L'état mémoire est volontairement perdu ; la reprise
// recharge le transcript (philosophie « reconnect » du projet).
// `profile` relaunches it on another connection profile (cf. moveSession); `noEffort` stops the
// session's own effort from being carried over when the target has none (a compatible server).
function restartSession(id, { model, effort, profile, noEffort } = {}, cb) {
  const st = agentSession(id);
  // Same rule as resumeLaunchArgs: the session's own effort unless one is asked for, and no model
  // unless one is asked for — the CLI restores it, forcing one would empty the prompt cache.
  const relaunch = () => launchSession({ resumeId: id, model: model || undefined, effort: noEffort ? undefined : (effort || (st && st.effort) || undefined), profile: profile || (st && st.profileId) || undefined }, cb);
  if (!st) return relaunch();
  // A driver's kill resolves once its process is gone (the Claude CLI, agents such as Vibe: they lock
  // their sessions). A fixed delay was shorter than the time a CLI mid-turn needs to exit, so the old
  // and the new one overlapped.
  let gone;
  try { gone = Promise.resolve(driverFor(st).kill(st)).catch(() => {}); } catch (_) { gone = Promise.resolve(); }
  st.input.close();
  st.abort.abort();
  st.ended = true;
  live.delete(id);
  capped(gone, 5000).then(relaunch);
}

const capped = (p, ms) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  t.unref?.();
  p.then(() => { clearTimeout(t); resolve(); });
});

// Moves a session to another connection profile (engines with the `profiles` capability): stopped
// if it is running, then resumed on the target from its transcript, same id, same group and tags. A
// turn in progress is lost, like for a restart. The rules of what has to be picked live in
// planProfileMove.
function moveSession(id, { profile: profileId, model, effort } = {}, cb) {
  if (!/^[A-Za-z0-9._-]+$/.test(id || '')) return cb(err400('invalid session id'));
  const sess = scanAllSessions().find((s) => s.id === id);
  if (!sess) return cb(err400('session not found'));
  if (!capabilitiesOf(sess.provider).profiles) {
    return cb(err400('This session cannot move to another account: its provider has no connection profiles.'));
  }
  const st = agentSession(id);
  const fromId = profileOfSession(id);
  // A profile that has been removed since: its kind is unknown, so it is treated as a server.
  const source = fromId ? (findProfile(fromId) || { id: fromId, kind: 'compatible' }) : null;
  const plan = planProfileMove({ source, target: findProfile(profileId), model, effort, currentEffort: st && st.effort });
  if (plan.error) return cb(err400(plan.error));
  return restartSession(id, { model: plan.model, effort: plan.effort, profile: plan.profile, noEffort: plan.dropEffort }, cb);
}

// ── Reprise après un redémarrage de hooked ───────────────────────────────────────────────────────
//
// Les sessions vivent dans CE processus, donc `mise deploy` (launchd kickstart -k) les tue toutes —
// c'est le compromis assumé du modèle « hooked possède le process », et le plus gros irritant au
// quotidien. On tient donc un instantané du jeu piloté sur disque et on le rejoue au démarrage.
// Le tour en cours est perdu (il ne nous a jamais appartenu), mais les sessions redeviennent
// pilotables sans aller les repêcher une par une.

const DRIVEN_MAX = 6;                     // chaque reprise = un process claude, on borne le boot
const DRIVEN_FRESH_MS = 12 * 3600 * 1000; // hooked éteint plus longtemps → on ne réveille rien
const SNAPSHOT_MS = 10000;

// Choisit ce qui mérite d'être repris. Pure et exportée : c'est la seule partie qui décide, et la
// tester ne doit pas demander de lancer une vraie session.
function pickResumable(snap, now = Date.now()) {
  const list = snap && Array.isArray(snap.sessions) ? snap.sessions : [];
  if (!list.length) return [];
  // Un instantané sans date ou périmé ne dit plus rien de l'intention de l'utilisateur.
  const ts = Date.parse((snap && snap.ts) || '');
  if (!Number.isFinite(ts) || now - ts > DRIVEN_FRESH_MS || now - ts < 0) return [];
  return list.filter((s) => s && typeof s.id === 'string' && s.id && typeof s.cwd === 'string' && s.cwd)
    .slice(0, DRIVEN_MAX);
}

function drivenSnapshot() {
  const out = [];
  for (const [id, st] of live) {
    if (!id || st.ended) continue;
    out.push({
      // effort = the EFFECTIVE one (hot changes included), the value a resume has to repeat exactly.
      id, cwd: st.cwd, model: st.launchModel || null, effort: st.effort || st.launchEffort || null,
      permissionMode: st.permissionMode || null, autoApprove: !!st.autoApprove,
      // The connection profile: a resume has to run on the same account or server.
      profile: st.profileId || null,
      // busy = a turn was in flight (including blocked on a question/permission): those sessions
      // get an automatic "Continue" on resume — the restart stole their turn.
      busy: !!st.busy,
    });
  }
  return out;
}

// ponytail: instantané par sondage (10 s) plutôt que sur chaque mutation du registre — `live` est
// muté depuis six endroits (lancement, init, kill, restart, échec, fin de readLoop) et en oublier un
// donnerait un fichier faux, ce qui est pire qu'une fenêtre de 10 s. Passer à un `setLive/dropLive`
// centralisé si la fenêtre devient un problème.
let lastDriven = null;
function saveDriven() {
  const sessions = drivenSnapshot();
  const body = JSON.stringify(sessions);
  if (body === lastDriven) return; // rien n'a changé : pas d'écriture
  lastDriven = body;
  try { fs.writeFileSync(DRIVEN_FILE, JSON.stringify({ ts: new Date().toISOString(), sessions })); } catch (_) {}
}

const SNAPSHOT_TIMER = Symbol.for('hooked.agent.snapshotTimer');
function startDrivenSnapshot() {
  if (globalThis[SNAPSHOT_TIMER]) return;
  const t = setInterval(saveDriven, SNAPSHOT_MS);
  t.unref?.(); // ne doit jamais retenir le processus à la sortie
  globalThis[SNAPSHOT_TIMER] = t;
}

// Launch arguments for one snapshot entry. The MODEL is deliberately not passed: at resume the CLI
// restores the model the session was running, and a `--model` overrides it — measured on real
// restarts, sessions flipped opus ↔ fable at every deploy, and caches are per model, so each flip
// re-cached 300k+ tokens. The EFFORT has to be passed, identical: the CLI does not restore it, and a
// different effective effort empties the messages cache just the same (claude-code#66005). Pure,
// exported for the tests.
function resumeLaunchArgs(s) {
  return {
    resumeId: s.id, cwd: s.cwd,
    effort: s.effort || undefined,
    permissionMode: s.permissionMode || undefined,
    autoApprove: s.autoApprove,
    // Passed even though launchSession would find it again: the snapshot is the fresher record.
    profile: s.profile || undefined,
  };
}

// Relance les sessions pilotées au moment du dernier arrêt. Séquentiel et espacé : chaque reprise
// spawne un CLI qui relit son transcript, les lancer d'un bloc ferait un pic pour rien. Une session
// qui ATTENDAIT reprend sans prompt, donc sans consommer de tour. Une session tuée EN PLEIN TOUR
// (`busy` au dernier instantané, y compris bloquée sur une question/permission — l'attente
// re-surgira) reçoit un « Continue » automatique : le redémarrage lui a volé son tour, on le
// relance. HOOKED_NO_CONTINUE=1 coupe ce prompt sans couper la reprise.
function resumeDrivenSessions(cb) {
  const done = typeof cb === 'function' ? cb : () => {};
  if (process.env.HOOKED_NO_RESUME) return done(null, { resumed: 0, skipped: 'HOOKED_NO_RESUME' });
  let snap = null;
  try { snap = JSON.parse(fs.readFileSync(DRIVEN_FILE, 'utf8')); } catch (_) { return done(null, { resumed: 0 }); }
  const take = pickResumable(snap);
  if (!take.length) return done(null, { resumed: 0 });
  const failed = [];
  let i = 0;
  const next = () => {
    const s = take[i++];
    if (!s) return done(null, { resumed: take.length - failed.length, failed });
    launchSession(resumeLaunchArgs(s), (err) => {
      if (err) failed.push({ id: s.id, error: (err && err.message) || String(err) });
      // Best-effort: deliverReply waits for the session's readiness on its own, and a failure
      // here must not block the rest of the boot line.
      else if (s.busy && !process.env.HOOKED_NO_CONTINUE) deliverReply(s.id, 'Continue', () => {});
      setTimeout(next, 1500);
    });
  };
  next();
}

// ── Auto-compact ─────────────────────────────────────────────────────────────────────────────────
//
// For a session left waiting on the user (cache model in src/lib/promptCache.js). Once the cache is
// cold, the next message re-writes the whole conversation at the cache-write rate. A `/compact`
// started while the cache is still warm re-reads it at the read rate and leaves a summary in its
// place, so coming back — an hour or a day later — re-caches the summary, not the thread.
// One scheduler tick per minute over the registry: a session idle with nothing pending, large
// enough to be worth it, whose cache enters its last minutes gets `/compact` — measured through
// the SDK input: a turn of its own, closed by a `result`, no assistant message. Opt-in in hooked's
// settings (`autoCompact`): a compaction is lossy, trading the exact thread for a cheap resume. It
// never repeats on its own — the compaction resets the cache clock, so the session is only
// eligible again once a real turn has grown its context past the threshold.

const AUTO_COMPACT_TICK_MS = 60_000;
const AUTO_COMPACT_TIMER = Symbol.for('hooked.agent.autoCompactTimer');

function seedCacheClock(st, id) {
  let prev = null;
  try { prev = scanSessions().find((x) => x.id === id) || null; } catch (_) {}
  const u = prev && prev.lastUsage;
  if (!u) return;
  const ts = Date.parse(u.ts || '');
  if (Number.isFinite(ts)) st.lastRequestAt = ts;
  st.lastUsage = { contextTokens: u.contextTokens, ttl: u.ttl };
}

// What the registry knows of a session's cache clock: { lastRequestAt, ttl, contextTokens }.
function agentCache(st) {
  return {
    lastRequestAt: st.lastRequestAt || null,
    ttl: st.lastUsage ? st.lastUsage.ttl : null,
    contextTokens: st.lastUsage ? st.lastUsage.contextTokens : null,
  };
}

// Idle, turn closed, nothing pending: the only state in which an automatic compaction makes sense.
// A question or a permission blocks the turn (canUseTool), and a busy session refreshes its own cache.
function isIdleWaiting(st) {
  return !!st && !st.ended && !!st.sawMsg && !st.busy && !st.pendingAsk;
}

// Whether the tick should compact this entry now — pure over (st, settings, now), exported for the
// tests. Never on a cold cache (compactDue): it would pay the re-write it is meant to avoid.
function shouldAutoCompact(st, { enabled = false, minContextK = 0 } = {}, now = Date.now()) {
  if (!enabled || !st || st.autoCompacting || !isIdleWaiting(st)) return false;
  // Auto-compact exists to compact while the Anthropic prompt cache is still warm, which makes it
  // cheap. A compatible server has no such cache: compacting there is only a loss.
  if (st.profileKind === 'compatible') return false;
  const cache = agentCache(st);
  if (!cache.contextTokens || cache.contextTokens < minContextK * 1000) return false;
  return compactDue(cache, now);
}

// Through the driver's `compact(st)`: a promise for the end of the compaction, or null when it
// cannot. The driver reports the work itself, so busy is left to it.
function startAutoCompact(st) {
  const drv = driverFor(st);
  let run = null;
  try { run = drv && typeof drv.compact === 'function' ? drv.compact(st) : null; } catch (_) { run = null; }
  if (!run) return false;
  st.autoCompacting = true;
  Promise.resolve(run).catch(() => {}).finally(() => { st.autoCompacting = false; });
  return true;
}

function autoCompactTick(now = Date.now()) {
  const opts = readSettings().autoCompact;
  if (!opts || !opts.enabled) return;
  for (const st of live.values()) if (shouldAutoCompact(st, opts, now)) startAutoCompact(st);
}

// Started at boot (src/hooks.server.js) whatever the setting — the tick reads it, so switching it
// on takes effect without a restart. Pinned on globalThis like the snapshot timer.
function startAutoCompactScheduler() {
  if (globalThis[AUTO_COMPACT_TIMER]) return;
  const t = setInterval(autoCompactTick, AUTO_COMPACT_TICK_MS);
  t.unref?.();
  globalThis[AUTO_COMPACT_TIMER] = t;
}

function agentCacheInfo(id) { const st = agentSession(id); return st ? agentCache(st) : null; }

// ── Model switch vs. warm cache (PreModelSwitch hook) ────────────────────────────────────────────
//
// Caches are per model: a switch throws the whole cached conversation away, and the CLI knows how
// much that is (`context_tokens`, `estimated_cache_write_usd`). Headless, its own confirm dialog
// has nowhere to show, so for a switch WE asked (source 'sdk') the hook denies while the cache is
// warm and keeps the figures for the UI, which asks the user and calls again with `force`.
// Switches we did not initiate (a /model typed into the session) are left to the CLI's own rules.
// Pure over (st, input), exported for the tests: null = no opinion, else { allow, held? }.
function decideModelSwitch(st, input) {
  if (!input || input.source !== 'sdk' || !st || !st.modelSwitch) return null;
  // The CLI keeps its own clock and calls the cache warm for an hour after any request, whichever
  // server answered it. On a compatible server there is no cache to throw away, and the "cost" it
  // would quote is Anthropic's.
  if (st.profileKind === 'compatible') return { allow: true };
  if (st.modelSwitch.force || !input.prompt_cache_warm) return { allow: true };
  return {
    allow: false,
    held: {
      fromModel: input.from_model || null,
      toModel: input.to_model || null,
      contextTokens: input.context_tokens || 0,
      estimatedCacheWriteUsd: input.estimated_cache_write_usd || 0,
      cacheTtl: input.cache_ttl || null,
    },
  };
}

async function preModelSwitchHook(st, input) {
  const d = decideModelSwitch(st, input);
  if (!d) return {};
  if (d.held) st.modelSwitch.held = d.held;
  const out = { hookEventName: 'PreModelSwitch', permissionDecision: d.allow ? 'allow' : 'deny' };
  if (!d.allow) out.permissionDecisionReason = 'hooked: the prompt cache is warm — confirm the switch from the dashboard';
  return { hookSpecificOutput: out };
}

// Purge l'état volatil dérivé du flux (activité / suggestion) pour toutes les sessions vivantes :
// utilisé par le resync manuel des Réglages, qui servait avant à vider les caches de capture tmux.
function clearAgentState() {
  for (const st of live.values()) { st.activity = null; st.followup = null; }
}

// One prompt on a throwaway fork of a live session, for work that must not touch its conversation
// (cf. extensions/learning), through its driver's `sideFork(st, opts)` (Claude: claudeSideFork; pi:
// piSideFork). Answers { text, costUsd, turns, isError }.
function canSideFork(st) {
  if (!st || !st.id) return false;
  const drv = driverFor(st);
  return !!drv && typeof drv.sideFork === 'function' && (typeof drv.canSideFork !== 'function' || drv.canSideFork(st));
}

async function sideFork(id, { prompt, allowTool = () => false, maxTurns = 8, timeoutMs = 5 * 60_000 } = {}) {
  const st = agentSession(id);
  if (!canSideFork(st)) throw err400('no live session with a side fork for this id');
  return driverFor(st).sideFork(st, { prompt, allowTool, maxTurns, timeoutMs });
}

// Claude's: same options as the parent, so the request reuses its cached prefix; tools are refused
// by a PreToolUse hook rather than removed, since removing them would change that prefix. Not
// persisted, and hook.cjs skips it (HOOKED_SIDE_FORK), so no session shows up in the dashboard.
// Needs the parent's launch (its env and MCP servers).
function claudeCanSideFork(st) { return !!st.sdkLaunch; }

async function claudeSideFork(st, { prompt, allowTool = () => false, maxTurns = 8, timeoutMs = 5 * 60_000 } = {}) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  timer.unref?.();
  const allowed = (name, input) => { try { return !!allowTool(name, input); } catch (_) { return false; } };
  const REFUSED = 'Not available in this review.';
  const opts = {
    ...sdkOptions({
      cwd: st.cwd, model: st.model, effort: st.effort, permissionMode: st.permissionMode, resumeId: st.id, st,
      env: { ...st.sdkLaunch.env, HOOKED_SIDE_FORK: '1' }, mcp: st.sdkLaunch.mcp, ...launchInputs(st.cwd),
    }),
    abortController: abort,
    forkSession: true,
    persistSession: false,
    includePartialMessages: false,
    promptSuggestions: false,
    maxTurns,
    stderr: () => {},
    canUseTool: async (name, input) => (allowed(name, input)
      ? { behavior: 'allow', updatedInput: input }
      : { behavior: 'deny', message: REFUSED }),
    hooks: {
      PreToolUse: [{ hooks: [async (input) => ({ hookSpecificOutput: allowed(input.tool_name, input.tool_input)
        ? { hookEventName: 'PreToolUse', permissionDecision: 'allow' }
        : { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: REFUSED } })] }],
    },
  };
  let text = '';
  let result = null;
  try {
    for await (const msg of query({ prompt, options: opts })) {
      if (msg.type === 'assistant') {
        const t = (msg.message?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
        if (t) text = t;
      } else if (msg.type === 'result') result = msg;
    }
  } finally {
    clearTimeout(timer);
  }
  if (abort.signal.aborted && !result) throw new Error('review timed out');
  return {
    text: (typeof result?.result === 'string' && result.result.trim()) || text,
    costUsd: result?.total_cost_usd || 0,
    turns: result?.num_turns ?? null,
    isError: !!result?.is_error,
  };
}

export {
  agentAlive, agentSession, liveSessionIds, liveSessionCwds, notifyAgent,
  agentBusy, agentActivity, agentFollowup, agentLastProse, agentMode, agentAutoApprove, agentPendingAsk,
  agentSupportedCommands, agentToolCatalog,
  applyMessage, readLoop, waitForExit, permissionQuestion, handleToolPermission, makeInputQueue, userMessage, parseEnvBlock, loginEnv, withoutServerEnv, hookedMcpServer, sessionIdForLaunchKey, profileForNewSession,
  subscribeAgent, streamSnapshot,
  resolveLaunchForSession, sessionLaunchMap, profileOfSession,
  launchSession, killSession, restartSession, moveSession, forkDriven, forkDriven as forkPi,
  deliverReply, answerQuestion, questionAnswers, answerQuestionFreeText, answerPlan, answerPermission, answerPendingSelection,
  interruptSession, setMode, setModelEffort, setAutoApprove, alwaysAllowRules, clearAgentState,
  closeAfterTurn, resumeDrivenSessions, startDrivenSnapshot, pickResumable, saveDriven, failStartup, resumeLaunchArgs,
  withTerminalTools,
  isRequestStart, shouldAutoCompact, startAutoCompact, autoCompactTick, startAutoCompactScheduler, agentCacheInfo, decideModelSwitch,
  formatInteractiveCommand, whenReady, settleReady,
  parseBangCommand, formatLocalCommand, stripAnsi,
  PLAN_ACTIONS, err400, sideFork, canSideFork, trackClaudeTools, sdkPermissionResult, launchInputs,
  claudeStart, claudeReady, claudePrompt, claudeCancel, claudeKill, claudeSetMode, claudeSetConfig, claudeCompact,
  claudeBash, claudeRecordCommand, claudeLiveCommands, claudeToolCatalog, claudeCanSideFork, claudeSideFork,
};
