/*
 * The review loop: counts each driven session's (Claude or pi) turns and tool iterations, and once enough
 * went by, asks a side fork of the session (cf. ctx.sideFork) what it learned. The fork answers in
 * JSON; hooked validates and writes. The existing skills are in the prompt and every tool is refused,
 * so the review is one turn: each extra turn would re-read the whole conversation.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { reviewDue, reviewPrompt, parseReviewAnswer } from '../lib/learning.js';
import { ensureLibrary, listLearned, applyActions, addReview } from './library.js';

const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (_) { return ''; } };
// The core's facade (server/ext/context.js): sideFork, agentSession, liveSessionIds. Set by start.
let ctx = null;
export function useReviewContext(c) { ctx = c; }

const COUNTERS = (globalThis[Symbol.for('hooked.learning.counters')] ??= new Map());

function counter(id) {
  let c = COUNTERS.get(id);
  if (!c) COUNTERS.set(id, (c = { turns: 0, toolIters: 0, running: false, lastReviewAt: null }));
  return c;
}

// The `turn:end` event (docs/extensions.md); hooked's own /compact is not a turn of the session.
// `noop`: an extension command settled a pi session with no model turn.
export function onTurnEnd({ sessionId: id, toolIters, waiting, isError, ephemeral, closing, compact, noop }) {
  if (!id || isError || ephemeral || closing || compact || noop) return;
  if (!ctx?.agentSession(id)?.sideFork) return;
  const c = counter(id);
  c.turns += 1;
  c.toolIters += toolIters || 0;
  if (waiting || c.running || !reviewDue(c)) return;
  runReview(id, { trigger: 'auto' }).catch((e) => console.error(`[hooked] learning review ${id}: ${e.message || e}`));
}

export async function runReview(id, { trigger = 'manual', focus = '' } = {}) {
  const st = ctx.agentSession(id);
  if (!st || !st.sideFork) throw Object.assign(new Error('not a live session driven by hooked on an engine with side forks (Claude, pi)'), { code: 400 });
  const c = counter(id);
  if (c.running) throw Object.assign(new Error('a review of this session is already running'), { code: 409 });
  c.running = true;
  const reviewId = crypto.randomBytes(6).toString('hex');
  const startedAt = new Date().toISOString();
  const base = { id: reviewId, session: id, trigger, startedAt };
  try {
    const dir = ensureLibrary();
    const { skills: listed, locked } = listLearned();
    const skills = listed.map((s) => ({ ...s, raw: readText(s.path) }));
    const prompt = reviewPrompt({ skills, locked, dir, focus: String(focus || '').trim() });
    // Two turns at most: the answer, plus room for one refused tool call before it.
    const res = await ctx.sideFork(id, { prompt, allowTool: () => false, maxTurns: 2 });
    const parsed = parseReviewAnswer(res.text, { existing: skills.map((s) => s.name), locked });
    const applied = applyActions(parsed.actions, { session: id, review: reviewId });
    const r = { ...base, endedAt: new Date().toISOString(), costUsd: res.costUsd, turns: res.turns, applied, rejected: parsed.rejected, error: res.isError ? 'the review turn failed' : parsed.error };
    addReview(r);
    return r;
  } catch (e) {
    const r = { ...base, endedAt: new Date().toISOString(), applied: [], rejected: [], error: e.message || String(e) };
    addReview(r);
    throw e;
  } finally {
    c.running = false;
    c.turns = 0;
    c.toolIters = 0;
    c.lastReviewAt = new Date().toISOString();
  }
}

// Live sessions a review can run on, with their counters, for the page.
export function liveCounters() {
  return ctx.liveSessionIds()
    .filter((id) => ctx.agentSession(id)?.sideFork)
    .map((id) => ({ id, cwd: ctx.agentSession(id).cwd, engine: ctx.agentSession(id).engine, ...counter(id) }));
}

export function forgetEnded() {
  const alive = new Set(ctx.liveSessionIds());
  for (const id of COUNTERS.keys()) if (!alive.has(id) && !COUNTERS.get(id).running) COUNTERS.delete(id);
}
