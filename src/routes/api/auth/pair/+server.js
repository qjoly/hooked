import { json } from '@sveltejs/kit';
import { createDeviceToken, loginAllowed, noteLoginFailure, rateKeyOf } from '#server/auth.js';
import { exchangePairCode } from '#server/pairing.js';
import { readJson } from '#lib/server/respond.js';

// POST { code, name? } → { ok, token, id, name, scopes }: an app trades a one-time pairing code
// (Settings → Access → Pair a device) for a device token. Public (exempt from the guard in
// server/auth.js): the code is the credential. 400 bad body, 401 unknown / expired / used code,
// 429 too many failures (shared with the password login's per-IP limit).
export async function POST(event) {
  const body = await readJson(event.request);
  const r = exchangePairCode(body, { ip: rateKeyOf(event), createToken: createDeviceToken, gate: loginAllowed, fail: noteLoginFailure });
  return json(r.body, { status: r.status, headers: { 'Cache-Control': 'no-store', ...(r.headers || {}) } });
}
