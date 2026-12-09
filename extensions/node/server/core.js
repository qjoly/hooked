/*
 * The core, as the extension's context gives it (docs/extensions.md, server/ext/context.js): set by
 * start(), read by every file of the extension that needs hooked (its data dir, its settings, the
 * auth verifiers, the session sources, the relay policy). Nothing here imports the core.
 */
let CTX = null;

export function useNodeContext(ctx) { CTX = ctx; }

export function core() {
  if (!CTX) throw new Error('the node extension is not started (no context)');
  return CTX;
}

export const hasCore = () => !!CTX;

// A core feature flag (settings.featureFlags), off unless exactly true.
export const flag = (name) => core().hookedSettings()?.featureFlags?.[name] === true;
