/*
 * Fork d'une session Claude à partir d'un message (driver.fork de l'engine `claude`).
 *
 * Principe : un transcript Claude Code est un JSONL append-only où chaque ligne porte un
 * `uuid` stable et un `sessionId` (= nom du fichier). Forker « à partir d'un message » =
 * copier le PRÉFIXE brut du transcript jusqu'à la ligne de ce message (incluse), réécrire
 * le `sessionId` sur un nouvel id, écrire ce préfixe dans `<projet>/<newId>.jsonl` ; la branche
 * est ensuite reprise (`claude --resume <newId>`) par forkDriven dans agent.js. La session
 * d'origine n'est JAMAIS touchée (fichier distinct) — c'est une vraie branche indépendante.
 *
 * Le point de coupe (`forkUuid`) est l'uuid exposé par buildConversation sur chaque bulle.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { findProfile, modelToKeepOnFork } from '../profiles.js';

const err400 = (msg) => Object.assign(new Error(msg), { code: 400 });

function safeParse(line) { try { return JSON.parse(line); } catch (_) { return null; } }

// Nombre de tool_use sans tool_result correspondant parmi les objets fournis. Sert à
// détecter un préfixe non reprenable (tour coupé en plein appel d'outil) avant le resume.
function danglingToolUses(parsed) {
  const results = new Set();
  for (const j of parsed) {
    if (j && j.type === 'user' && j.message && Array.isArray(j.message.content)) {
      for (const b of j.message.content) if (b && b.type === 'tool_result' && b.tool_use_id) results.add(b.tool_use_id);
    }
  }
  let open = 0;
  for (const j of parsed) {
    if (j && j.type === 'assistant' && j.message && Array.isArray(j.message.content)) {
      for (const b of j.message.content) if (b && b.type === 'tool_use' && b.id && !results.has(b.id)) open++;
    }
  }
  return open;
}

// Construit les lignes du transcript forké : préfixe JSONL [début .. ligne `forkUuid`]
// (incluse), `sessionId` réécrit sur `newId`. Pur (aucune I/O) → testable seul.
// Garde-fou : si la dernière ligne retenue laisse un tool_use sans résultat (tour interrompu),
// on retire les lignes de fin jusqu'à rééquilibrer — sinon le resume part d'un état cassé.
function buildForkLines(rawText, forkUuid, newId) {
  const kept = [];     // lignes JSON réécrites (strings)
  const parsed = [];   // objets correspondants (pour le contrôle d'équilibre)
  let found = false;
  for (const line of String(rawText).split('\n')) {
    if (!line) continue;
    const j = safeParse(line);
    if (!j) continue; // ligne corrompue : ignorée (cohérent avec parseTranscript/buildConversation)
    if (j.sessionId) j.sessionId = newId;
    kept.push(JSON.stringify(j));
    parsed.push(j);
    if (j.uuid && j.uuid === forkUuid) { found = true; break; }
  }
  if (!found) return { found: false, lines: [] };
  while (kept.length && danglingToolUses(parsed) > 0) { kept.pop(); parsed.pop(); }
  return { found: true, lines: kept };
}

// Writes the branch of `opts.source` (the scanned session) cut at `opts.forkUuid`. The fork is a
// new session id with no launch record yet: it runs on the profile of the original, with a model
// that profile can take. `discard()` removes the branch if its launch fails.
function forkClaudeSession(id, opts, ctx = {}) {
  const sess = opts.source;
  const forkUuid = opts.forkUuid;
  if (!/^[A-Za-z0-9-]{6,}$/.test(forkUuid || '')) throw err400('invalid message (uuid)');
  if (!sess || !sess.file) throw err400('session not found');

  let raw;
  try { raw = fs.readFileSync(sess.file, 'utf8'); } catch (_) { throw err400('unreadable transcript'); }

  const newId = crypto.randomUUID();
  const { found, lines } = buildForkLines(raw, forkUuid, newId);
  if (!found) throw err400('message not found in transcript');
  if (!lines.length) throw err400('nothing to fork at this point');

  const newFile = path.join(path.dirname(sess.file), newId + '.jsonl');
  try { fs.writeFileSync(newFile, lines.join('\n') + '\n'); }
  catch (e) { throw new Error('fork write failed: ' + (e.message || e)); }

  const profileId = (typeof ctx.profileOf === 'function' && ctx.profileOf(id)) || undefined;
  const keepModel = modelToKeepOnFork(findProfile(profileId), sess.model);
  return {
    // on reprend dans le dossier d'origine de la session (cwd conservé dans le préfixe copié)
    sessionId: newId,
    cwd: sess.project,
    launch: { model: opts.model || keepModel, profile: profileId },
    discard: () => { try { fs.unlinkSync(newFile); } catch (_) {} },
  };
}

export { buildForkLines, danglingToolUses, forkClaudeSession };
