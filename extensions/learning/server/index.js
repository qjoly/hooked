/*
 * The Learning extension's lifecycle: while it is on, driven Claude sessions load the learned
 * library as a plugin (`plugins`, decided at launch) and report their turns to the review loop.
 * Applies to sessions launched or resumed after the switch.
 */
import { ensureLibrary, useLibraryDir } from './library.js';
import { onTurnEnd, forgetEnded, useReviewContext } from './review.js';

let sweep = null;

export default {
  start(ctx) {
    useLibraryDir(ctx.hookedDir);
    useReviewContext(ctx);
    sweep = setInterval(forgetEnded, 10 * 60_000);
    sweep.unref?.();
  },
  stop() {
    clearInterval(sweep);
    sweep = null;
  },
  plugins: () => [{ type: 'local', path: ensureLibrary() }],
  on: { 'turn:end': onTurnEnd },
};
