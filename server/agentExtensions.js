/*
 * What modules add to driven Claude sessions without the core importing them: SDK plugins loaded
 * at launch, and a callback at the end of each turn. A module registers in start() and leaves in
 * stop(). Pinned on globalThis so a Vite reload keeps the registrations.
 */
const REG = (globalThis[Symbol.for('hooked.agent.extensions')] ??= new Map());

export function registerAgentExtension(id, ext) { REG.set(id, ext || {}); }
export function unregisterAgentExtension(id) { REG.delete(id); }

// [{ type: 'local', path }] from every extension, for sdkOptions().
export function extensionPlugins(ctx) {
  const out = [];
  for (const [id, ext] of REG) {
    try { for (const p of ext.plugins?.(ctx) || []) if (p && p.path) out.push(p); }
    catch (e) { console.error(`[hooked] agent extension ${id}: ${e.message || e}`); }
  }
  return out;
}

// A turn of a driven session ended (not hooked's own /compact). `isError`, `ephemeral` and
// `closing` let each extension skip what it does not want.
export function emitTurnEnd(info) {
  for (const [id, ext] of REG) {
    if (!ext.onTurnEnd) continue;
    try { ext.onTurnEnd(info); } catch (e) { console.error(`[hooked] agent extension ${id}: ${e.message || e}`); }
  }
}

export function emitInterrupt(id) {
  for (const [name, ext] of REG) {
    if (!ext.onInterrupt) continue;
    try { ext.onInterrupt(id); } catch (e) { console.error(`[hooked] agent extension ${name}: ${e.message || e}`); }
  }
}

// A composer line an extension handles itself instead of sending it to the agent: the first
// non-null result wins. Throws what the extension throws (e.g. a 400 on bad syntax).
export function extensionCommand(id, text) {
  for (const ext of REG.values()) {
    const r = ext.onCommand?.(id, text);
    if (r != null) return r;
  }
  return null;
}
