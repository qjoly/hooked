/*
 * Fork d'une session à partir d'un message, par son engine (driver.fork, cf. forkDriven dans
 * agent.js) : Claude copie le préfixe du transcript (server/engines/claudeFork.js), pi forke par
 * RPC. La branche est reprise dans une nouvelle session pilotée (modèle/effort optionnels, prompt
 * optionnel envoyé au démarrage).
 */
import { scanAllSessions } from './sessions.js';
import { forkDriven, err400 } from './agent.js';
import { isIncognitoSession, setSessionMeta } from './sessionMeta.js';

// `forkUuid` = the message to fork from (pi clones the whole session without one).
function forkSession({ id, forkUuid, prompt, model, effort, permissionMode }, cb) {
  if (!/^[A-Za-z0-9._-]+$/.test(id || '')) return cb(err400('invalid session id'));
  const sess = scanAllSessions().find((s) => s.id === id);
  if (!sess) return cb(err400('session not found'));
  forkDriven(id, { cwd: sess.project, prompt, model, effort, permissionMode, forkUuid }, (err, info) => {
    if (err) return cb(err);
    // Une branche d'une session incognito reste incognito : sans ça le fork disparaîtrait de
    // l'écran au moment même où on le crée (le mode ne montre que les sessions marquées).
    try { if (isIncognitoSession(id)) setSessionMeta(info.sessionId, { incognito: true }); } catch (_) {}
    cb(null, { ...info, forkedFrom: id });
  });
}

export { buildForkLines, danglingToolUses } from './engines/claudeFork.js';
export { forkSession };
