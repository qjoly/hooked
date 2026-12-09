/*
 * Session trash, every engine through its hooks (docs/providers.md): `setArchived(s, true)` takes a
 * listed session out of its store (Claude: into <project>/bin/; pi and journals: renamed .trashed),
 * `listTrashed(provider)` and `restore(provider, id)` read and undo it, once per store as the scan
 * does. Reversible by design: nothing is deleted here.
 */
import { findSessionAny } from './sessions.js';
import { engineForSession, providerStores, attributeIn } from './providers.js';

// Strict allowlist: engines may build a path from it.
const isValidId = (id) => typeof id === 'string' && /^[A-Za-z0-9._:-]+$/.test(id) && !id.includes('..');

// Only a session the dashboard lists can be trashed (never a sub-agent, never a trashed one).
function trashSession(id, cb) {
  const done = typeof cb === 'function' ? cb : () => {};
  try {
    if (!isValidId(id)) return done({ code: 400, message: 'invalid session id' });
    const s = findSessionAny(id);
    if (!s || !s.file) return done({ code: 404, message: 'session not found (already in trash?)' });
    const eng = engineForSession(s);
    if (!eng || typeof eng.setArchived !== 'function') return done({ code: 400, message: `${s.provider} sessions have no trash` });
    const r = eng.setArchived(s, true);
    if (!r) return done({ code: 500, message: `could not archive ${s.provider} session` });
    return done(null, { id, from: s.file, to: typeof r === 'string' ? r : null, project: s.projectName || null, provider: s.provider });
  } catch (e) {
    return done({ code: 500, message: e.message || String(e) });
  }
}

// The first store holding the id in its trash restores it.
function restoreSession(id, cb) {
  const done = typeof cb === 'function' ? cb : () => {};
  try {
    if (!isValidId(id)) return done({ code: 400, message: 'invalid session id' });
    for (const { engine, providers } of providerStores()) {
      if (typeof engine.restore !== 'function') continue;
      const r = engine.restore(providers[0], id);
      if (r) return done(null, { id, from: r.from || null, to: r.to || null });
    }
    return done({ code: 404, message: 'session not in trash' });
  } catch (e) {
    return done({ code: e.code || 500, message: e.message || String(e) });
  }
}

// Every store's trashed sessions, most recently trashed first.
function listTrashed() {
  const out = [];
  for (const store of providerStores()) {
    const { engine, providers } = store;
    if (typeof engine.listTrashed !== 'function') continue;
    let list = [];
    try { list = engine.listTrashed(providers[0]) || []; } catch (e) { console.warn(`[hooked] ${engine.id} trash: ${(e && e.message) || e}`); }
    for (const t of list) {
      if (!t || !t.id) continue;
      out.push({
        id: t.id, title: t.title, firstPrompt: t.firstPrompt,
        project: t.project, projectName: t.projectName,
        lastTs: t.lastTs, cost: t.cost, userPrompts: t.userPrompts,
        trashedAt: t.trashedAt || null, provider: attributeIn(store, t),
      });
    }
  }
  out.sort((a, b) => String(b.trashedAt || '').localeCompare(String(a.trashedAt || '')));
  return out;
}

export { trashSession, restoreSession, listTrashed };
