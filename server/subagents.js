/*
 * Reconstruit la liste des sous-agents lancés via l'outil Agent/Task : on apparie chaque
 * tool_use (consigne) avec son tool_result (résultat final) par tool_use_id.
 * Les tours internes du sous-agent ne sont PAS dans ce transcript (seuls entrée+sortie le sont).
 *
 * Suivi en direct : chaque agent a son propre fichier `<session>/subagents/agent-<id>.jsonl`, plus
 * un `agent-<id>.meta.json` qui porte le `toolUseId` de l'appel (le seul lien fiable entre une carte
 * déclarée et son fichier tant que le tool_result n'est pas écrit) et `finished: true` une fois
 * l'agent terminé. Un agent pas encore fini est `pending` ici ; `subagentStatus()` en fait
 * `running` ou `stopped` selon que la session vit encore (l'agent meurt avec son CLI).
 *
 * Agent lancé en fond : son tool_result n'est qu'un accusé (« Async agent launched… »), pas un
 * résultat. La fin arrive par une `<task-notification>` (mêmes trois porteurs que
 * server/background.js) et le rapport est le `SubagentHandback` du sous-agent, dans son fichier.
 */
import fs from 'node:fs';
import path from 'node:path';
import { costForUsage } from './pricing.js';
import { transcriptRows, memoByFile } from './transcriptCache.js';

const declaredSubagents = memoByFile((fp) => {
  const rows = transcriptRows(fp);
  if (!rows) return null;
  const calls = []; // ordre d'apparition
  const byId = new Map();
  for (const j of rows) {
    if (j.type === 'assistant' && j.message && Array.isArray(j.message.content)) {
      for (const b of j.message.content) {
        if (b.type === 'tool_use' && (b.name === 'Agent' || b.name === 'Task') && b.id) {
          if (byId.has(b.id)) continue; // même tool_use dupliqué dans le transcript (resume/compaction) → une seule carte
          const inp = b.input || {};
          const call = {
            id: b.id,
            type: inp.subagent_type || null,
            description: inp.description || '',
            prompt: String(inp.prompt || '').slice(0, 12000),
            result: null,
            ts: j.timestamp || null,
            model: null, totalTokens: null, toolUses: null, durationMs: null, cost: null,
            agentId: null, // rempli depuis toolUseResult.agentId → permet le drill-in /api/agent
            background: false, // lancé en fond : le tool_result n'est qu'un accusé de lancement
            state: null,       // 'done' | 'failed' | 'stopped' | null (pas encore fini, cf. buildSubagents)
          };
          calls.push(call);
          byId.set(b.id, call);
        }
      }
    } else if (j.type === 'user' && j.message && Array.isArray(j.message.content)) {
      const tur = j.toolUseResult; // métadonnées du sous-agent : usage, resolvedModel, totalTokens…
      for (const b of j.message.content) {
        if (b.type === 'tool_result' && byId.has(b.tool_use_id)) {
          const call = byId.get(b.tool_use_id);
          const c = b.content;
          const txt = Array.isArray(c)
            ? c.filter((x) => x && x.type === 'text').map((x) => x.text || '').join('\n')
            : (typeof c === 'string' ? c : '');
          if ((tur && tur.status === 'async_launched') || RE_ASYNC_ACK.test(txt)) {
            call.background = true;
            if (tur && tur.resolvedModel) call.model = tur.resolvedModel;
            const m = txt.match(RE_ACK_AGENT_ID);
            if (m && !call.agentId) call.agentId = m[1];
          } else {
            call.result = txt.slice(0, 12000);
            call.state = 'done';
          }
          if (tur && tur.usage) {
            call.model = tur.resolvedModel || null;
            call.totalTokens = tur.totalTokens || 0;
            call.toolUses = tur.totalToolUseCount || 0;
            call.durationMs = tur.totalDurationMs || 0;
            call.cost = costForUsage(tur.usage, tur.resolvedModel).total;
          }
          if (tur && tur.agentId) call.agentId = tur.agentId;
        }
      }
    }
    const note = notificationText(j);
    if (note) applyNotification(byId, note);
  }
  return calls;
});

const RE_ASYNC_ACK = /^Async agent launched successfully/;
const RE_ACK_AGENT_ID = /agentId:\s*([\w-]+)/;
const RE_NOTE_TOOLUSE = /<tool-use-id>\s*(\S+?)\s*<\/tool-use-id>/;
const RE_NOTE_STATUS = /<status>\s*([\w-]+)\s*<\/status>/;
const RE_NOTE_RESULT = /<result>([\s\S]*?)<\/result>/;
const RE_NOTE_USAGE = {
  totalTokens: /<subagent_tokens>(\d+)<\/subagent_tokens>/,
  toolUses: /<tool_uses>(\d+)<\/tool_uses>/,
  durationMs: /<duration_ms>(\d+)<\/duration_ms>/,
};
// Le rapport a été livré par SubagentHandback : la notif ne le répète pas, on le lira dans le
// fichier de l'agent.
const RE_HANDBACK_STUB = /delivered to you as a message from/i;
const FAILED = new Set(['failed', 'error']);
const STOPPED = new Set(['killed', 'stopped', 'cancelled', 'canceled', 'timeout']);

// La même complétion arrive sur un, deux ou trois porteurs (cf. server/background.js).
function notificationText(j) {
  let t = null;
  if (j.type === 'queue-operation') t = j.content;
  else if (j.type === 'attachment' && j.attachment && j.attachment.type === 'queued_command') t = j.attachment.prompt;
  else if (j.type === 'user' && j.message && typeof j.message.content === 'string') t = j.message.content;
  return typeof t === 'string' && t.includes('<task-notification>') ? t : null;
}

function applyNotification(byId, note) {
  const id = note.match(RE_NOTE_TOOLUSE);
  const call = id && byId.get(id[1]);
  if (!call || !call.background) return;
  const st = (note.match(RE_NOTE_STATUS) || [])[1];
  if (!st) return;
  const s = st.toLowerCase();
  call.state = FAILED.has(s) ? 'failed' : STOPPED.has(s) ? 'stopped' : 'done';
  const r = note.match(RE_NOTE_RESULT);
  if (r && r[1].trim() && !RE_HANDBACK_STUB.test(r[1])) call.result = r[1].trim().slice(0, 12000);
  for (const [k, re] of Object.entries(RE_NOTE_USAGE)) {
    const m = note.match(re);
    if (m) call[k] = Number(m[1]);
  }
}

function buildSubagents(fp) {
  const declared = declaredSubagents(fp);
  if (!declared) return [];
  const metas = readAgentMetas(fp);
  const byToolUse = new Map();
  for (const [agentId, meta] of metas) if (meta.toolUseId) byToolUse.set(meta.toolUseId, agentId);
  // Copies : le résultat mémoïsé est partagé, et l'état vivant (meta, fichier de l'agent) change
  // sans que le transcript parent bouge.
  const calls = declared.map((c) => {
    const agentId = c.agentId || byToolUse.get(c.id) || null;
    return withLiveState({ ...c, agentId }, fp, metas.get(agentId));
  });
  const known = new Set(calls.map((c) => c.agentId).filter(Boolean));
  return [...calls, ...discoverRunningSubagents(fp, known, metas)];
}

function subagentsDir(fp) {
  return path.join(path.dirname(fp), path.basename(fp, '.jsonl'), 'subagents');
}

// agentId → meta.json, pour les agents du dossier plat (ceux d'un Workflow sont dans un sous-dossier).
function readAgentMetas(fp) {
  const dir = subagentsDir(fp);
  const out = new Map();
  let names;
  try { names = fs.readdirSync(dir); } catch (_) { return out; }
  for (const n of names) {
    if (!n.startsWith('agent-') || !n.endsWith('.meta.json')) continue;
    out.set(n.slice('agent-'.length, -'.meta.json'.length), readAgentMeta(path.join(dir, n)));
  }
  return out;
}

// Un agent pas encore fini reçoit sa progression lue dans son propre fichier ; un agent de fond
// terminé, son rapport (le parent n'en a que l'accusé de lancement).
function withLiveState(call, fp, meta) {
  if (!call.state && meta && meta.finished === true) call.state = 'done';
  if (!call.agentId) return call;
  const needProgress = !call.state;
  const needReport = call.state && !call.result;
  if (!needProgress && !needReport) return call;
  const file = path.join(subagentsDir(fp), `agent-${call.agentId}.jsonl`);
  const p = agentProgress(file);
  if (!p) return call;
  if (needReport && p.report) call.result = p.report;
  if (needProgress) {
    call.progress = { toolUses: p.toolUses, lastTool: p.lastTool, lastText: p.lastText, updatedAt: p.updatedAt };
    if (!call.model && p.model) call.model = p.model;
  }
  return call;
}

/*
 * Ce que l'agent est en train de faire, lu dans son fichier : nombre d'appels d'outils, dernier
 * outil (nom + argument court), dernière phrase, date de la dernière écriture. Mémoïsé par
 * (inode, taille, mtime) : un agent qui ne bouge pas ne coûte qu'un stat par poll.
 */
const agentProgress = memoByFile((file) => {
  let data, st;
  try { data = fs.readFileSync(file, 'utf8'); st = fs.statSync(file); } catch (_) { return null; }
  let toolUses = 0, lastTool = null, lastText = null, report = null, model = null;
  for (const line of data.split('\n')) {
    if (!line || !line.includes('"assistant"')) continue;
    let j;
    try { j = JSON.parse(line); } catch (_) { continue; }
    if (j.type !== 'assistant' || !j.message || !Array.isArray(j.message.content)) continue;
    if (j.message.model && j.message.model !== '<synthetic>') model = j.message.model;
    for (const b of j.message.content) {
      if (!b) continue;
      if (b.type === 'tool_use') {
        if (b.name === 'SubagentHandback') {
          const m = b.input && b.input.message;
          if (typeof m === 'string' && m.trim()) report = m.trim().slice(0, 12000);
          continue;
        }
        toolUses++;
        lastTool = { name: b.name, detail: toolDetail(b.input), ts: j.timestamp || null };
      } else if (b.type === 'text' && b.text && b.text.trim()) {
        lastText = b.text.trim();
      }
    }
  }
  return {
    toolUses, lastTool, model,
    lastText: lastText ? lastText.split('\n').filter(Boolean).pop().slice(0, 300) : null,
    report: report || (lastText ? lastText.slice(0, 12000) : null),
    updatedAt: new Date(st.mtimeMs).toISOString(),
  };
}, 64);

// Argument le plus parlant d'un appel d'outil, sur une ligne.
function toolDetail(input) {
  if (!input || typeof input !== 'object') return '';
  const v = input.description || input.command || input.file_path || input.path || input.pattern
    || input.url || input.query || input.prompt || '';
  return String(v).replace(/\s+/g, ' ').trim().slice(0, 160);
}

/*
 * Statut affiché d'un sous-agent. `alive` : la session (donc son CLI, qui porte les agents) tourne
 * encore. Un agent jamais terminé dans une session morte a été coupé avec elle.
 */
function subagentStatus(a, alive) {
  if (a.state === 'failed') return 'failed';
  if (a.state === 'stopped') return 'stopped';
  if (a.state === 'done') return 'done';
  return alive ? 'running' : 'stopped';
}

/*
 * Agents que le transcript principal ne DÉCLARE pas encore. Un skill lancé en commande slash
 * (/code-review) délègue à un sous-agent foreground, et le CLI n'écrit le tour parent — donc le
 * `tool_use` que buildSubagents apparie — qu'une fois ce sous-agent terminé. Pendant tout son
 * travail, la seule trace est son propre fichier, qui lui grossit en direct : sans cette passe,
 * l'onglet des sous-agents reste vide exactement quand on voudrait regarder dedans.
 *
 * Les agents d'un run de Workflow sont laissés de côté : la carte Workflows les rend déjà, avec
 * leurs phases (cf. server/workflows.js).
 */
function discoverRunningSubagents(fp, known, metas = readAgentMetas(fp)) {
  const dir = subagentsDir(fp);
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return []; }
  const out = [];
  for (const e of entries) {
    if (!e.isFile() || !e.name.startsWith('agent-') || !e.name.endsWith('.jsonl')) continue;
    const agentId = e.name.slice('agent-'.length, -'.jsonl'.length);
    if (known.has(agentId)) continue;
    const file = path.join(dir, e.name);
    let st;
    try { st = fs.statSync(file); } catch (_) { continue; }
    const meta = metas.get(agentId) || readAgentMeta(path.join(dir, `agent-${agentId}.meta.json`));
    const head = readAgentHead(file);
    out.push(withLiveState({
      id: 'running-' + agentId,
      agentId,
      type: meta.agentType || null,
      description: meta.description || head.description || '',
      prompt: head.prompt || '',
      result: null,          // en cours : le résultat n'existe pas encore
      ts: head.ts || new Date(st.birthtimeMs || st.mtimeMs).toISOString(),
      model: null, totalTokens: null, toolUses: null, durationMs: null, cost: null,
      background: meta.requestShape === 'background',
      // lancé par un autre sous-agent (agents imbriqués) : le parent ne le déclare jamais
      parentAgentId: meta.parentAgentId || null,
      state: null,
      running: meta.finished !== true,
    }, fp, meta));
  }
  return out;
}

function readAgentMeta(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (_) { return {}; }
}

// Première consigne du sous-agent : son premier tour `user`, le seul endroit où sa mission est
// écrite tant que le parent n'a pas journalisé le `tool_use` correspondant.
function readAgentHead(file) {
  let data;
  try { data = fs.readFileSync(file, 'utf8'); } catch (_) { return {}; }
  for (const line of data.split('\n')) {
    if (!line) continue;
    let j;
    try { j = JSON.parse(line); } catch (_) { continue; }
    if (j.type !== 'user' || !j.message) continue;
    const c = j.message.content;
    const text = typeof c === 'string'
      ? c
      : (Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n') : '');
    const t = text.trim();
    if (!t) continue;
    return { prompt: t.slice(0, 12000), description: t.split('\n')[0].slice(0, 200), ts: j.timestamp || null };
  }
  return {};
}

export { buildSubagents, discoverRunningSubagents, subagentStatus };
