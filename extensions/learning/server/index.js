/*
 * The Learning extension's lifecycle (cf. server/extensions.js): while it is on, driven Claude sessions
 * load the learned library as a plugin and report their turns to the review loop. Applies to
 * sessions launched or resumed after the switch.
 */
import { registerAgentExtension, unregisterAgentExtension } from '#server/agentExtensions.js';
import { ensureLibrary } from './library.js';
import { onTurnEnd, forgetEnded } from './review.js';

let sweep = null;

export default {
  start() {
    registerAgentExtension('learning', {
      plugins: () => [{ type: 'local', path: ensureLibrary() }],
      onTurnEnd,
    });
    sweep = setInterval(forgetEnded, 10 * 60_000);
    sweep.unref?.();
  },
  stop() {
    unregisterAgentExtension('learning');
    clearInterval(sweep);
    sweep = null;
  },
};
