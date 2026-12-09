/*
 * Single entry point for the session scan, every provider included (cf. server/providers.js):
 * Claude Code transcripts, pi session files, journals of ACP / external providers. Same return
 * shape for all (blankSummary + `provider` + `engine`).
 */
import { scanSessions } from './transcript.js';
import { scanPiSessions } from './pi.js';
import { scanProviderSessions, providerStores, attributeIn } from './providers.js';

// Explicit folders (tests, the search index pointed at a fixture) keep the historical two-store
// scan; the normal call goes through the provider registry.
function scanAllSessions(projectsDir, piSessionsDir) {
  if (projectsDir !== undefined || piSessionsDir !== undefined) {
    const tag = (engine) => (s) => { s.provider = s.provider || engine; s.engine = engine; return s; };
    return [...scanSessions(projectsDir).map(tag('claude')), ...scanPiSessions(piSessionsDir).map(tag('pi'))];
  }
  return scanProviderSessions();
}

// Resolves ONE session by id, every provider included. Every route / module receiving a session
// `id` goes through here, never through scanSessions() alone — otherwise a non-Claude session is a
// 404 although the route only needs `s.project`.
//
// Same answer as scanProviderSessions().find(), without scanning every store: stores are walked in
// the scan's order (the first store holding the id wins there too), and a store whose engine has
// the optional `find(provider, id)` hook answers for itself (Claude: one stat per project folder
// instead of listing them all). Nothing is cached here: every call reads the stores again, so a
// session created, trashed, restored, moved or grown shows up at once, and the hook's own caches
// are invalidated on what can change its answer. A hook that throws falls back to the scan.
function findSessionAny(id, projectsDir, piSessionsDir) {
  if (!id) return null;
  if (projectsDir !== undefined || piSessionsDir !== undefined) {
    return scanAllSessions(projectsDir, piSessionsDir).find((x) => x.id === id) || null;
  }
  for (const store of providerStores()) {
    const { engine, providers } = store;
    const s = findInStore(engine, providers[0], id);
    if (!s) continue;
    s.provider = attributeIn(store, s);
    s.engine = engine.id;
    return s;
  }
  return null;
}

function findInStore(engine, provider, id) {
  if (typeof engine.find === 'function') {
    try { return engine.find(provider, id) || null; } catch (e) { console.warn(`[hooked] ${engine.id} find: ${(e && e.message) || e}`); }
  }
  if (typeof engine.scan !== 'function') return null;
  let list = [];
  try { list = engine.scan(provider) || []; } catch (e) { console.warn(`[hooked] ${engine.id} scan: ${(e && e.message) || e}`); }
  return list.find((x) => x && x.id === id) || null;
}

export { scanAllSessions, findSessionAny };
