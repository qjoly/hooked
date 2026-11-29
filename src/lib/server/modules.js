// API routes of a module answer 404 while the module is switched off (Settings → Modules), or while
// the feature flag it sits behind (manifest `flag`) is off.
import { MODULES, moduleOn } from '#modules/index.js';
import { readSettings } from '#server/settings.js';
import { flagOn } from '#lib/featureFlags.js';
import { fail } from './respond.js';

// Why a module's routes are closed, or null when they are open. `flag` is an extra feature flag a
// route needs on top of the module's own (gatedFlag).
function closed(id, flag, settings = readSettings()) {
  const mod = MODULES.find((m) => m.id === id);
  const label = mod?.label || id;
  if (!mod) return `the ${label} module is off (Settings → Modules)`;
  // The module's own flag first: moduleOn is false while it is off, and "the module is off" would
  // send the user to the Modules card, where a flagged module does not even show.
  if (mod.flag && !flagOn(settings, mod.flag)) return `the ${label} module needs the ${mod.flag} feature flag (Settings → Feature flags)`;
  if (!moduleOn(settings, id)) return `the ${label} module is off (Settings → Modules)`;
  if (flag && !flagOn(settings, flag)) return `the ${label} module needs the ${flag} feature flag (Settings → Feature flags)`;
  return null;
}

export function gated(id, handler) {
  return (event) => {
    const why = closed(id, null);
    return why ? fail(404, why) : handler(event);
  };
}

// gated() plus a feature flag of its own: for a route of a module that a later flag opens (the hub's
// remote driving behind multiMachineDrive, say).
export function gatedFlag(id, flag, handler) {
  return (event) => {
    const why = closed(id, flag);
    return why ? fail(404, why) : handler(event);
  };
}

export { closed as moduleClosedReason };
