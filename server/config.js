/*
 * Configuration & chemins. Les dossiers de données sont surchargeables par env
 * (utile pour les tests : on pointe sur des fixtures). Par défaut : ~/.claude.
 *   HOOKED_PROJECTS_DIR  → transcripts (défaut ~/.claude/projects)
 *   HOOKED_DATA_DIR      → events.jsonl / launches.jsonl (défaut ~/.claude/hooked)
 *   HOOKED_PORT          → port HTTP (défaut 4123)
 *   HOOKED_CLAUDE_JSON   → config globale Claude Code (défaut ~/.claude.json)
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DEFAULT_EFFORT } from '../src/lib/models.js';

const HOME = os.homedir();
const PROJECTS_DIR = process.env.HOOKED_PROJECTS_DIR || path.join(HOME, '.claude', 'projects');
const HOOKED_DIR = process.env.HOOKED_DATA_DIR || path.join(HOME, '.claude', 'hooked');
const EVENTS_FILE = path.join(HOOKED_DIR, 'events.jsonl');
// Connection profiles (cf. server/profiles.js): where a driven session sends its requests — the
// Anthropic account to use, or an Anthropic-compatible server such as LM Studio. Absent = only the
// implicit `default` profile, i.e. today's behaviour.
const PROFILES_FILE = path.join(HOOKED_DIR, 'profiles.json');
// MCP servers hooked adds to every session, whatever the account (cf. server/mcpServers.js).
// HOOKED_MCP_COMMON_FILE points it elsewhere, e.g. a ConfigMap the Helm chart mounts.
const MCP_COMMON_FILE = process.env.HOOKED_MCP_COMMON_FILE || path.join(HOOKED_DIR, 'mcp-common.json');
// journal des lancements faits par hooked (cwd, modèle, effort, worktree), pour l'historique.
const LAUNCHES_FILE = path.join(HOOKED_DIR, 'launches.jsonl');
// résolution persistée session_id (claude) → modèle/effort : garde l'effort et le modèle affichés
// même après la fin de la session (le registre en mémoire, lui, ne survit pas au processus).
const SESSION_LAUNCH_FILE = path.join(HOOKED_DIR, 'session-launch.jsonl');
// Instantané du jeu de sessions PILOTÉES (cf. server/agent.js). Les sessions vivent dans le
// processus hooked : un redémarrage les tue toutes. Ce fichier est ce qui permet de les reprendre au
// démarrage suivant. Écrasé, pas append : c'est un état courant, pas un journal.
const DRIVEN_FILE = path.join(HOOKED_DIR, 'driven-sessions.json');
// status snapshots: one JSON file per session carrying the *real* account info (effort, rate
// limits, context). Two producers, one format — `statusline-tap.sh` for a session opened in a
// terminal, `server/agent-status.js` for an SDK-driven one (no TUI, hence no statusline render).
const STATUS_DIR = path.join(HOOKED_DIR, 'status');
// Dernière liste de commandes « / » qu'une session pilotée a déclarée (Query.supportedCommands).
// Seule source pour les skills embarqués dans le binaire (/code-review…) : sans ce cache, l'écran
// « New session » — qui n'a par définition aucune session à interroger — ne les proposerait jamais.
const SDK_COMMANDS_FILE = path.join(HOOKED_DIR, 'sdk-commands.json');
// Claude Code's global config (~/.claude.json). Carries `cachedUsageUtilization`, the account
// quota cache the CLI refreshes: the only local source for *model-scoped* buckets (e.g. the
// weekly Fable limit), which the statusline payload does not expose (5h / 7d only).
const CLAUDE_JSON = process.env.HOOKED_CLAUDE_JSON
  || path.join(process.env.CLAUDE_CONFIG_DIR || HOME, '.claude.json');
// --- Provider pi + Mistral (cf. docs/port-pi.md) ---
// Pi stocke ses sessions JSONL sous ~/.pi/agent/sessions/--<cwd encodé>--/<ts>_<id>.jsonl
// (overridable via PI_CODING_AGENT_SESSION_DIR, comme pi lui-même, ou HOOKED_PI_SESSIONS_DIR).
// Pas de hooks fichier côté pi : l'état live vient du registre agent.js (driver RPC) et, pour les
// sessions lancées hors hooked, du mtime du fichier de session (cf. server/pi.js).
const PI_AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(HOME, '.pi', 'agent');
const PI_SESSIONS_DIR = process.env.HOOKED_PI_SESSIONS_DIR
  || process.env.PI_CODING_AGENT_SESSION_DIR
  || path.join(PI_AGENT_DIR, 'sessions');
// Source d'événements live : hook.cjs (Claude) uniquement — pi n'a pas de hooks fichier.
const EVENTS_FILES = [EVENTS_FILE];
const ROOT = path.join(import.meta.dirname, '..');
// Le front Svelte est buildé dans dist/ (npm run build) — seule source servie.
const PUBLIC_DIR = path.join(ROOT, 'dist');
const PORT = parseInt(process.env.HOOKED_PORT || '4123', 10);

// Argument `--model` accepté : alias de famille (`opus`) ou version explicite (`opus-4-7`).
// Regex stricte : garde-fou contre une valeur inconnue passée à l'Agent SDK (`model` / `setModel`).
// La *liste* des modèles/efforts proposés n'est plus figée ici : elle est dérivée du binaire claude
// (cf. server/capabilities.js).
const MODEL_ARG_RE = /^(claude-)?(opus|sonnet|haiku|fable)(-\d+(-\d+)?)?$/;
const isValidModelArg = (m) => typeof m === 'string' && MODEL_ARG_RE.test(m);

// Modes de permission Claude Code proposés au sélecteur (liste blanche des cibles). Le changement
// est une requête de contrôle de l'Agent SDK (cf. agent.setMode → Query.setPermissionMode) : plus
// besoin de cycler au clavier ni de relire le footer du TUI pour vérifier qu'on est arrivé.
const PERMISSION_MODES = ['default', 'auto', 'plan'];

// Modes valides au LANCEMENT d'une session (option `permissionMode` de l'Agent SDK) — sur-ensemble
// du cycle live ci-dessus. Liste blanche stricte : garde-fou contre une valeur inconnue.
const LAUNCH_PERMISSION_MODES = ['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions', 'dontAsk'];

// Défauts modèle/effort/mode lus depuis la config Claude Code de l'utilisateur (~/.claude), à
// chaque appel (pas de cache) : si l'utilisateur change son défaut dans Claude Code, le
// sélecteur « Nouvelle session » de hooked le reflète sans redémarrage. settings.local.json
// surcharge settings.json (même ordre de priorité que Claude Code). Clés lues : `model`,
// `effortLevel` et `permissions.defaultMode`. On valide contre les listes blanches ; tout
// inconnu retombe sur opus/high/default.
function readClaudeDefaults() {
  let model = null, effort = null, mode = null;
  for (const f of ['settings.json', 'settings.local.json']) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(HOME, '.claude', f), 'utf8'));
      if (j && typeof j.model === 'string') model = j.model;
      if (j && typeof j.effortLevel === 'string') effort = j.effortLevel;
      if (j && j.permissions && typeof j.permissions.defaultMode === 'string') mode = j.permissions.defaultMode;
    } catch (_) { }
  }
  // Si Claude Code stocke l'ID complet (`claude-opus-4-7`), on retire le préfixe pour obtenir
  // une valeur acceptée par `--model`. Inconnu → fallback opus.
  const normalized = typeof model === 'string' ? model.toLowerCase() : '';
  return {
    model: isValidModelArg(normalized) ? normalized : 'opus',
    // effort : valeur libre de la config utilisateur (validée par charset, pas contre une liste
    // figée) ; le vrai contrôle contre les efforts dispos se fait au lancement (cf. isValidEffort).
    effort: (typeof effort === 'string' && /^[a-z]+$/.test(effort)) ? effort : DEFAULT_EFFORT,
    mode: LAUNCH_PERMISSION_MODES.includes(mode) ? mode : 'default',
  };
}

// First words of the prompt the Digest extension runs headless: those runs are hooked's own work,
// so the session list, the stats and the auto-tags skip them, whether Digest is on or not.
const DIGEST_PROMPT_PREFIX = 'You are writing a concise daily engineering digest';

export { DIGEST_PROMPT_PREFIX, HOME, PROJECTS_DIR, HOOKED_DIR, EVENTS_FILE, PROFILES_FILE, MCP_COMMON_FILE, LAUNCHES_FILE, SESSION_LAUNCH_FILE, DRIVEN_FILE, STATUS_DIR, SDK_COMMANDS_FILE, CLAUDE_JSON, PI_AGENT_DIR, PI_SESSIONS_DIR, EVENTS_FILES, ROOT, PUBLIC_DIR, PORT, PERMISSION_MODES, LAUNCH_PERMISSION_MODES, isValidModelArg, readClaudeDefaults };
