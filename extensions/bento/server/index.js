/*
 * The Bento extension's lifecycle. The loops start once the boot resumed the driven sessions:
 * before that, a session a restart is bringing back would look gone and be finished in Bento.
 * Every process holds the runs of the sessions it drives; only the service finishes the runs whose
 * session is gone and announces the machines (server/bento.js).
 */
import { useBentoContext, onTurnEnd, onSessionEnd, startLoops, stopLoops } from './bento.js';

export default {
  start(ctx) { useBentoContext(ctx); },
  afterResume() { startLoops(); },
  stop() { stopLoops(); },
  on: { 'turn:end': onTurnEnd, 'session:end': onSessionEnd },
};
