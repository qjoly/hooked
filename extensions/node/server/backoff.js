// Reconnection delays of the tunnel: exponential from 1 s to 60 s, with jitter so nodes cut off
// together do not all come back in the same second. Pure.
export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_MAX_MS = 60_000;

// The wait before attempt `attempt` (0 = first retry): half the exponential step, plus a random
// half of it. Within [step/2, step], step = min(max, base·2^attempt).
export function nextDelay(attempt, { base = BACKOFF_BASE_MS, max = BACKOFF_MAX_MS, random = Math.random } = {}) {
  const n = Math.max(0, Math.min(30, Math.floor(Number(attempt) || 0)));
  const step = Math.min(max, base * 2 ** n);
  return Math.round(step / 2 + random() * (step / 2));
}
