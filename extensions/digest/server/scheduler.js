/*
 * Automatic daily digest generation. Started by the lifecycle in the service only (ctx.service), so
 * a bare `npm run live` never spawns `claude -p`. The configuration lives in settings.json
 * (`digest`: auto, hour, model) and is read at each tick, so toggling `auto` or the hour takes
 * effect without a restart. On start it backfills yesterday's digest if missing (when auto is on),
 * then fires every day at the configured local hour to generate the previous day. Manual
 * generation (POST /api/digest) works regardless of `auto`.
 */
import { startGeneration, readDigest, yesterdayLocal } from './digests.js';

let timer = null;
let readConfig = () => ({ auto: true, hour: 7 });

function cfg() {
  const d = readConfig();
  return d && typeof d === 'object' ? d : { auto: true, hour: 7 };
}

// ms until the next occurrence of the configured hour:00 in local time.
function msUntilNextRun() {
  const now = new Date();
  const next = new Date(now);
  next.setHours(cfg().hour, 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

function generateYesterdayIfMissing() {
  if (!cfg().auto) return;
  const date = yesterdayLocal();
  const existing = readDigest(date);
  if (existing && (existing.status === 'done' || existing.status === 'partial')) return;
  try { startGeneration(date); } catch (_) {}
}

function scheduleNext() {
  timer = setTimeout(() => {
    generateYesterdayIfMissing();
    scheduleNext();
  }, msUntilNextRun());
  timer.unref?.(); // the timer alone must not keep the process alive
}

// `config` reads settings.json's `digest` block.
function startDigestScheduler(config) {
  stopDigestScheduler();
  readConfig = config;
  generateYesterdayIfMissing(); // boot backfill (no-op if auto is off)
  scheduleNext();               // keeps running so toggling `auto` back on works live
}

function stopDigestScheduler() {
  clearTimeout(timer);
  timer = null;
}

export { startDigestScheduler, stopDigestScheduler };
