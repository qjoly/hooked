#!/usr/bin/env node
/*
 * Serveur MCP local (stdio) pour hooked.
 *
 * Client mince : chaque outil MCP appelle l'API HTTP de hooked sur localhost et renvoie
 * la réponse telle quelle. Toute la logique (pilotage Agent SDK, états, reprise…) reste côté serveur
 * hooked — il doit donc tourner (npm run dev / npm start) pour que ces outils marchent.
 *
 * Zéro dépendance (comme hook.cjs) : protocole JSON-RPC MCP implémenté à la main sur
 * stdin/stdout, messages délimités par des sauts de ligne (transport stdio MCP).
 *
 *   HOOKED_MCP_URL  → URL de base de l'API (défaut http://localhost:<HOOKED_PORT|4123>)
 *   HOOKED_PORT     → port de hooked (défaut 4123), utilisé si HOOKED_MCP_URL absent
 *   HOOKED_TOKEN    → bearer token sent with every request (cf. mcp/http.cjs), needed once
 *                     hooked's auth is on
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'hooked', version: '2.0.0' };

// The CLI adds these to the system prompt of every session that loads this server, so every session
// hooked drives (hookedMcpServer in server/agent.js), whatever the user's `systemPromptAppend`, which
// goes through `systemPrompt.append` and only when it is set. The language must be the one the
// apps give a Run button to.
const INSTRUCTIONS =
  'This session is shown in hooked, a web dashboard. There, a fenced code block labelled `bash` gets a ' +
  "Run button: one click runs the whole block in the session's working directory and sends you its " +
  'output. So put each command you suggest running in a ```bash block, without a `$ ` prompt, and keep ' +
  'alternatives in separate blocks. Never leave such a block unlabelled, and do not label `bash` ' +
  'anything that is not meant to run (output, logs, paths, commit messages): use ```text for those.';

// Text the extensions switched on add for this session (PR approval gate…), decided by hooked at
// launch (server/extensions.js sessionInstructions): part of the prompt prefix.
const SERVER_INSTRUCTIONS = process.env.HOOKED_EXTENSION_INSTRUCTIONS
  ? INSTRUCTIONS + '\n\n' + process.env.HOOKED_EXTENSION_INSTRUCTIONS
  : INSTRUCTIONS;

const { httpRequest, resultFrom } = require('./http.cjs');
const { parseToolFiles, toolsFromFiles, toolFilesOnDisk, mergeTools } = require('./extensionTools.cjs');

// --- définition des outils ----------------------------------------------------

function groupView(meta, id) {
  const mother = (meta[id] && meta[id].groupOf) || id;
  const kids = Object.keys(meta).filter((k) => meta[k].groupOf === mother)
    .sort((a, b) => (meta[a].groupAt || 0) - (meta[b].groupAt || 0));
  if (!kids.length) return null;
  return {
    mother,
    name: (meta[mother] && meta[mother].groupName) || null,
    members: [mother, ...kids].map((m) => ({ id: m, link: '/session/' + encodeURIComponent(m) })),
  };
}

async function groupOp(body) {
  let other = body.id;
  // Once `id` has left, nothing links it to its former group: read the group through another member.
  if (body.op === 'leave') {
    const before = await httpRequest('GET', '/api/session-meta');
    if (!before.ok) return before;
    const was = groupView((before.data && before.data.meta) || {}, body.id);
    other = was ? was.members.map((m) => m.id).find((m) => m !== body.id) : body.id;
  }
  const r = await httpRequest('POST', '/api/session-meta', body);
  if (!r.ok) return r;
  return { ok: true, data: { ok: true, group: groupView((r.data && r.data.meta) || {}, other) } };
}

// Modèles & efforts ne sont plus énumérés ici (liste figée = obsolète) : `type: string` libre,
// le serveur hooked valide contre les valeurs dérivées du binaire claude (cf. server/capabilities.js)
// et renvoie une erreur si la valeur est inconnue. MODES reste une liste (concept propre à hooked).
// Author of the agent's review replies: AGENT_AUTHOR of src/lib/reviewPrompt.js (an ES module).
const AGENT_AUTHOR = 'claude';
const MODES = ['default', 'auto', 'plan'];

const TOOLS = [
  {
    name: 'list_sessions',
    description:
      'Liste toutes les sessions Claude Code suivies par hooked (live + passées) avec leur état ' +
      "courant (working / waiting / attention / idle / ended), modèle, projet, coût et outil en cours. " +
      'Le champ `group` (`{ mother, name, members }`, null pour une session seule) dit à quel groupe ' +
      'de sessions elle appartient.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => httpRequest('GET', '/api/sessions'),
  },
  {
    name: 'get_session',
    description:
      "Détail complet d'une session : conversation, todos, fichiers touchés, sous-agents, " +
      'événements récents, question en attente éventuelle et groupe (`group`, cf. list_sessions). ' +
      'Le champ `link` (ex. `/session/<id>`) ' +
      "est un deep-link vers la session : pour diriger l'utilisateur vers elle dans hooked, émets un " +
      'lien markdown `[label](<link>)` (chemin RELATIF, pas une URL absolue) — le clic focalise la ' +
      'session dans l\'app sans rechargement.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'id de la session' } },
      required: ['id'],
      additionalProperties: false,
    },
    run: (a) => httpRequest('GET', '/api/session?id=' + encodeURIComponent(a.id)),
  },
  {
    name: 'list_providers',
    description:
      'Agent providers hooked can launch sessions on (start_session `provider`): id, label, engine ' +
      '(claude = Claude Code, pi = pi coding agent, acp = an Agent Client Protocol agent such as ' +
      'Gemini CLI, or an external engine), whether it is enabled, its model filters and capabilities.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => {
      const r = await httpRequest('GET', '/api/providers');
      if (!r.ok) return r;
      const list = (r.data && r.data.providers) || [];
      return {
        ok: true,
        data: {
          providers: list.map((p) => ({
            id: p.id, label: p.label, engine: p.engine, enabled: p.enabled, description: p.description,
            models: p.models, defaultModel: p.defaultModel,
            capabilities: Object.keys(p.capabilities || {}).filter((k) => p.capabilities[k]),
          })),
        },
      };
    },
  },
  {
    name: 'start_session',
    description:
      'Démarre une nouvelle session pilotée par hooked (ou reprend une session ' +
      'existante via resumeId), dans le dossier indiqué. `provider` choisit l\'agent (claude par ' +
      'défaut ; pi, ou tout provider des réglages — cf. list_providers). La réponse inclut `sessionId` et `link` ' +
      "(deep-link relatif `/session/<id>`) : pour pointer l'utilisateur vers la nouvelle session " +
      'dans hooked, émets un lien markdown `[label](<link>)`. Une session lancée depuis une session ' +
      'pilotée par hooked rejoint automatiquement le groupe de la session appelante, sauf `group: false`.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'dossier de travail (requis sauf reprise, où il est déduit)' },
        provider: { type: 'string', description: 'agent provider id (see list_providers): claude, pi, or a custom one such as gemini. Default: the settings default provider (a resumed session keeps its own).' },
        prompt: { type: 'string', description: 'premier message optionnel envoyé à la session' },
        model: { type: 'string', description: 'modèle optionnel. Claude : alias de famille (opus/sonnet/haiku/fable) ou version complète (ex. claude-opus-4-8). pi : `provider/id` (ex. mistral/devstral-medium-latest). Autres providers : un id que l\'agent annonce. Validé par le serveur.' },
        effort: { type: 'string', description: 'niveau d\'effort optionnel (low/medium/high/xhigh/max, + ultracode si claude ≥ 2.1.203). Validé par le serveur.' },
        resumeId: { type: 'string', description: 'id d\'une session existante à reprendre' },
        worktree: { type: 'boolean', description: 'new session only: create a git worktree on a new branch and start the session in it' },
        worktreeBase: { type: 'string', description: 'with worktree: branch or ref the worktree starts from (default: the remote default branch, e.g. origin/main)' },
        worktreeBranch: { type: 'string', description: 'with worktree: name of the new branch (default: named from the prompt)' },
        ephemeral: { type: 'boolean', description: 'the session archives itself once its task is done, when it is confident nothing is left to check (new session with a prompt only)' },
        group: { type: 'boolean', description: 'false pour lancer une session indépendante, hors du groupe de la session appelante (défaut : true)' },
      },
      additionalProperties: false,
    },
    // HOOKED_LAUNCH_KEY est injecté par hooked dans l'env de ce proxy (cf. hookedMcpServer) : il
    // désigne la session appelante, que la nouvelle session rejoint dans son groupe.
    run: ({ worktreeBase, worktreeBranch, ...a }) => {
      if (a.worktree) a.worktree = { base: worktreeBase, branch: worktreeBranch };
      return httpRequest('POST', '/api/launch', process.env.HOOKED_LAUNCH_KEY ? { ...a, parentKey: process.env.HOOKED_LAUNCH_KEY } : a);
    },
  },
  {
    name: 'group_sessions',
    description:
      "Met une session dans le groupe d'une autre (celui de `target`, qui garde sa session mère). " +
      'Si `id` est elle-même mère d\'un groupe, tout son groupe suit (fusion). Renvoie le groupe ' +
      'résultant : `{ mother, name, members: [{ id, link }] }`, `link` étant le deep-link relatif ' +
      '`/session/<id>` à émettre en markdown `[label](<link>)`.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'id de la session à grouper' },
        target: { type: 'string', description: 'id d\'une session du groupe à rejoindre' },
      },
      required: ['id', 'target'],
      additionalProperties: false,
    },
    run: (a) => groupOp({ op: 'join', id: a.id, target: a.target }),
  },
  {
    name: 'ungroup_session',
    description:
      'Sort une session de son groupe (elle redevient seule). Si c\'est la session mère, la plus ' +
      'ancienne de ses sessions filles prend sa place et hérite du nom. Renvoie ce qui reste du ' +
      "groupe quitté (`{ mother, name, members }`), ou `null` s'il ne reste qu'une session.",
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'id de la session à sortir' } },
      required: ['id'],
      additionalProperties: false,
    },
    run: (a) => groupOp({ op: 'leave', id: a.id }),
  },
  {
    name: 'set_group_mother',
    description: "Fait d'une session la mère de son groupe (l'ancienne mère devient la première fille). Renvoie le groupe.",
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'id de la session à promouvoir' } },
      required: ['id'],
      additionalProperties: false,
    },
    run: (a) => groupOp({ op: 'mother', id: a.id }),
  },
  {
    name: 'rename_group',
    description: "Renomme le groupe d'une session (n'importe quel membre fait l'affaire). Nom vide : retour au nom par défaut. Renvoie le groupe.",
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'id d\'une session du groupe' },
        name: { type: 'string', description: 'nouveau nom (vide pour le nom par défaut)' },
      },
      required: ['id', 'name'],
      additionalProperties: false,
    },
    run: (a) => groupOp({ op: 'rename', id: a.id, name: a.name }),
  },
  {
    name: 'stop_session',
    description: 'Stoppe une session. Action irréversible : le process Claude Code se termine.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'id de la session à stopper' } },
      required: ['id'],
      additionalProperties: false,
    },
    run: (a) => httpRequest('POST', '/api/kill', { id: a.id }),
  },
  {
    name: 'archive_this_session',
    description:
      'Archives the session you are running in; it stops once your current turn ends. Call it as your last ' +
      'action, only when you are highly confident the task is done with nothing left for the user to check, ' +
      'decide or follow up on in this session. If anything is uncertain or unfinished, do not call it.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => process.env.HOOKED_LAUNCH_KEY
      ? httpRequest('POST', '/api/kill', { launchKey: process.env.HOOKED_LAUNCH_KEY })
      : Promise.resolve({ error: 'this session is not driven by hooked, it cannot archive itself' }),
  },
  {
    name: 'reply_to_session',
    description:
      'Envoie un message texte à une session live (comme une saisie au clavier). Si une question ' +
      'AskUserQuestion est en attente, le texte est traité comme la réponse à valider.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'id de la session' },
        text: { type: 'string', description: 'message à envoyer' },
      },
      required: ['id', 'text'],
      additionalProperties: false,
    },
    run: (a) => httpRequest('POST', '/api/reply', { id: a.id, text: a.text }),
  },
  {
    name: 'reply_review_comment',
    description:
      'Répond dans un thread de revue de code (commentaire inline d\'une diff hooked). À utiliser ' +
      'quand un prompt de revue liste des commentaires avec leur thread_id : une réponse courte par ' +
      'commentaire — ce qui a été fait, ou pourquoi non. La réponse apparaît dans la diff, sous la ' +
      'ligne commentée. Le thread RESTE ouvert : le ranger est la décision du relecteur, il n\'y a ' +
      'pas d\'outil pour ça.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'id de la session' },
        thread_id: { type: 'string', description: 'id du thread (donné dans le prompt de revue)' },
        text: { type: 'string', description: 'réponse à poster dans le thread' },
      },
      required: ['id', 'thread_id', 'text'],
      additionalProperties: false,
    },
    run: (a) => httpRequest('POST', '/api/review', { id: a.id, action: 'reply', threadId: a.thread_id, text: a.text, author: AGENT_AUTHOR }),
  },
  {
    name: 'add_review_comment',
    description:
      'Opens a new code-review thread inline in the hooked diff, anchored on lines of a file. Use it ' +
      'when a hooked review prompt asks you to report findings as threads: one call per finding. ' +
      'Lines are 1-based and refer to the new side of the diff under review: the file on disk, unless ' +
      'the review prompt names a revision. Only files of the session\'s repositories can be commented. The ' +
      'thread stays open: archiving it is the reviewer\'s decision, there is no tool for it. The ' +
      'returned thread id is the one to pass to reply_review_comment if the reviewer answers.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'session id (given in the review prompt)' },
        file: { type: 'string', description: 'absolute path of the file (relative paths resolve against the session project)' },
        line: { type: 'integer', minimum: 1, description: 'first line the finding is about' },
        end_line: { type: 'integer', minimum: 1, description: 'last line, when the finding spans several lines' },
        text: { type: 'string', description: 'the finding, in Markdown: what is wrong, why it matters, the suggested fix' },
      },
      required: ['id', 'file', 'line', 'text'],
      additionalProperties: false,
    },
    run: (a) => httpRequest('POST', '/api/review', { id: a.id, action: 'claude-comment', file: a.file, start: a.line, end: a.end_line, text: a.text }),
  },
  {
    name: 'interrupt_session',
    description: 'Envoie Échap à une session live pour interrompre Claude en cours de travail.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'id de la session' } },
      required: ['id'],
      additionalProperties: false,
    },
    run: (a) => httpRequest('POST', '/api/interrupt', { id: a.id }),
  },
  {
    name: 'set_mode',
    description: 'Change le mode de permission d\'une session live (default / auto / plan).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'id de la session' },
        mode: { type: 'string', enum: MODES, description: 'mode de permission cible' },
      },
      required: ['id', 'mode'],
      additionalProperties: false,
    },
    run: (a) => httpRequest('POST', '/api/mode', { id: a.id, mode: a.mode }),
  },
  {
    name: 'set_model',
    description: 'Change le modèle et/ou l\'effort d\'une session live (au moins l\'un des deux requis).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'id de la session' },
        model: { type: 'string', description: 'nouveau modèle : alias de famille (opus/sonnet/haiku/fable) ou version complète (ex. claude-opus-4-8)' },
        effort: { type: 'string', description: 'nouvel effort (low/medium/high/xhigh/max, + ultracode si claude ≥ 2.1.203)' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    run: (a) => httpRequest('POST', '/api/model', { id: a.id, model: a.model, effort: a.effort }),
  },
  {
    name: 'search_sessions',
    description: 'Recherche plein-texte dans les conversations des sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'requête de recherche' },
        project: { type: 'string', description: 'filtrer sur un chemin de projet (optionnel)' },
        limit: { type: 'integer', description: 'nombre max de résultats (défaut 50)' },
      },
      required: ['q'],
      additionalProperties: false,
    },
    run: (a) => {
      const p = new URLSearchParams({ q: a.q });
      if (a.project) p.set('project', a.project);
      if (a.limit != null) p.set('limit', String(a.limit));
      return httpRequest('GET', '/api/search?' + p.toString());
    },
  },
];

// Scheduled tasks inside the calling session (server/sessionSchedules.js), named by its launch key.
const scheduleCall = (body) => (process.env.HOOKED_LAUNCH_KEY
  ? httpRequest('POST', '/api/session-schedules', { ...body, launchKey: process.env.HOOKED_LAUNCH_KEY })
  : Promise.resolve({ error: 'this session is not driven by hooked, it cannot schedule tasks in itself' }));
const SCHEDULE_TOOLS = [
  {
    name: 'schedule_in_session',
    description:
      'Schedules a prompt to be sent back to you in THIS session later, with the whole conversation as context: ' +
      'once ("in 20m", "at 15:00", "at 2026-12-01 09:00"), recurring ("every 10m") or on a cron schedule ' +
      '("cron 0 9 * * 1-5"). It arrives as a user message when you are idle; if the session ended, hooked resumes it. ' +
      'Use it to come back to something that is not ready yet (a CI run, a deploy, a review) instead of polling with ' +
      'sleep. A recurring task stops when your reply to it ends with LOOP_COMPLETE on its own line, after `times` ' +
      'runs, or after 100 runs. Keep intervals to how often the state really changes: every run is a full turn.',
    inputSchema: {
      type: 'object',
      properties: {
        when: { type: 'string', description: '"in 20m", "at 15:00", "every 10m" or "cron <5 fields>"' },
        prompt: { type: 'string', description: 'What to do when it fires, written for your future self' },
        times: { type: 'integer', minimum: 1, description: 'Recurring only: stop after this many runs' },
      },
      required: ['when', 'prompt'],
      additionalProperties: false,
    },
    run: (a) => scheduleCall({ op: 'add', when: a.when, prompt: a.prompt, times: a.times }),
  },
  {
    name: 'list_session_schedules',
    description: 'Lists the tasks scheduled in this session, with their id, schedule, runs and next run.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => scheduleCall({ op: 'list' }),
  },
  {
    name: 'cancel_session_schedule',
    description: 'Cancels a task scheduled in this session (id from list_session_schedules).',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
    run: (a) => scheduleCall({ op: 'cancel', id: a.id }),
  },
];
if (process.env.HOOKED_SESSION_SCHEDULES === '1') TOOLS.push(...SCHEDULE_TOOLS);

// Every core tool name, offered here or not: an extension tool may not take one.
function coreToolNames() {
  return new Set([...TOOLS, ...SCHEDULE_TOOLS].map((t) => t.name));
}

// Tools of the extensions switched on, after the core ones. hooked lists their files, in
// order, in HOOKED_EXTENSION_TOOLS when it spawns this server for a session; a server started without
// it (registered by hand) offers the ones found on disk that settings.json switches on. A tool whose name is already taken, by the
// core or by an earlier extension, is skipped: it would shadow that tool.
function hookedDataDir() {
  return process.env.HOOKED_DATA_DIR || path.join(require('node:os').homedir(), '.claude', 'hooked');
}

// Without hooked's list, the switches and `toolsWhen` of settings.json still apply. An unreadable
// file filters nothing.
function switchedOnOnDisk(files) {
  let s;
  try { s = JSON.parse(fs.readFileSync(path.join(hookedDataDir(), 'settings.json'), 'utf8')); } catch (_) { return files; }
  const sw = { ...(s.modules || {}), ...(s.extensions || {}) };
  return files.filter((file) => {
    let m;
    try { m = JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'extension.json'), 'utf8')); } catch (_) { return true; }
    const id = m.id || path.basename(path.dirname(file));
    if ((sw[id] ?? m.default ?? true) === false) return false;
    if (m.toolsWhen && String(m.toolsWhen).split('.').reduce((o, k) => (o == null ? o : o[k]), s) !== true) return false;
    return true;
  });
}

function extensionTools(list = process.env.HOOKED_EXTENSION_TOOLS) {
  const files = list != null
    ? parseToolFiles(list)
    : switchedOnOnDisk(toolFilesOnDisk(path.join(__dirname, '..'), process.env.HOOKED_EXTENSIONS_DIR || path.join(hookedDataDir(), 'extensions')));
  const taken = coreToolNames();
  const out = [];
  for (const file of files) {
    for (const t of toolsFromFiles([file], { httpRequest, resultFrom })) {
      if (taken.has(t.name)) { process.stderr.write(`[hooked] tool ${t.name} of ${file} skipped: the name is taken\n`); continue; }
      taken.add(t.name);
      out.push(t);
    }
  }
  return out;
}

// A session's whole list: the core tools, the extension tools anchored at their place among them
// (`after`), then the others in the order of `list` (mergeTools, mcp/extensionTools.cjs).
function servedToolList(list = process.env.HOOKED_EXTENSION_TOOLS) {
  return mergeTools(TOOLS, extensionTools(list));
}

// Computed on the first request: requiring this file (pi package, service) must not load every tools.cjs.
let served = null;
function servedTools() {
  if (!served) {
    const list = servedToolList();
    served = { list, byName: new Map(list.map((t) => [t.name, t])) };
  }
  return served;
}

// --- boucle JSON-RPC sur stdio ------------------------------------------------

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handle(msg) {
  const { id, method, params } = msg;
  // Notifications (pas d'id) : on ne répond pas.
  const isNotification = id === undefined || id === null;

  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: (params && params.protocolVersion) || PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
      instructions: SERVER_INSTRUCTIONS,
    });
  }

  if (method === 'tools/list') {
    return reply(id, {
      tools: servedTools().list.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    });
  }

  if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    const tool = servedTools().byName.get(name);
    if (!tool) return replyError(id, -32602, 'outil inconnu : ' + name);
    try {
      const r = await tool.run(args);
      return reply(id, resultFrom(r));
    } catch (e) {
      return reply(id, { content: [{ type: 'text', text: 'Erreur interne : ' + (e.message || e) }], isError: true });
    }
  }

  if (method === 'ping') return reply(id, {});

  // initialized / autres notifications : rien à faire.
  if (isNotification) return;

  return replyError(id, -32601, 'méthode non supportée : ' + method);
}

// Required as a module (the hooked pi package, pi-package/extensions/hooked.js, registers these
// same tools as native pi tools): export them and do not start the stdio server.
module.exports = { TOOLS, INSTRUCTIONS, SERVER_INSTRUCTIONS, resultFrom, httpRequest, extensionTools, servedToolList, coreToolNames };
if (require.main === module) startStdio();

function startStdio() {
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (_) {
      continue; // ligne illisible : on ignore (pas d'id → pas de réponse possible)
    }
    handle(msg).catch((e) => {
      if (msg && msg.id != null) replyError(msg.id, -32603, 'erreur interne : ' + (e.message || e));
    });
  }
});

// Pas d'exit explicite sur 'end' : on laisse l'event loop se vider (les appels HTTP en vol
// se terminent et impriment leur réponse), puis Node sort de lui-même quand stdin est fermé.
}
