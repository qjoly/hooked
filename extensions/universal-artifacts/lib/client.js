/**
 * The artifacts server's REST API, as one account sees it: every request carries the account's
 * token (printed by `artifacts user add <name>`) as `Authorization: Bearer`. The server answers
 * 404 alike to an unknown slug, a missing or unknown token and a refused Host header, so a 404
 * does not tell which.
 */

const TIMEOUT_MS = 10_000;

// → { ok: true, response } or { ok: false, status, error } (`status` null when the server could
// not be reached).
async function request(serverUrl, token, path) {
  const url = `${String(serverUrl).replace(/\/+$/, '')}${path}`;
  let response;
  try {
    response = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      // A redirect would carry the request elsewhere: it is reported, not followed.
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, status: null, error: `artifacts server unreachable at ${serverUrl}: ${err.cause?.message || err.message}` };
  }
  if (!response.ok) {
    const error = response.status === 404 ? 'not found, or the token was refused' : `artifacts server answered HTTP ${response.status}`;
    return { ok: false, status: response.status, error };
  }
  return { ok: true, response };
}

/**
 * The raw bytes of `slug` for the account of `token`, from the server at `serverUrl`
 * (e.g. http://127.0.0.1:4789) → { ok: true, content, contentType } or { ok: false, status, error }
 * (`status` null when the server could not be reached).
 */
export async function fetchArtifactRaw(serverUrl, token, slug) {
  const res = await request(serverUrl, token, `/api/artifacts/${encodeURIComponent(slug)}/raw`);
  if (!res.ok) return res;
  return {
    ok: true,
    content: Buffer.from(await res.response.arrayBuffer()),
    contentType: res.response.headers.get('content-type') || 'application/octet-stream',
  };
}

/**
 * The artifacts of the account of `token`, without their content →
 * { ok: true, artifacts: [{ slug, name, type, … }] } or { ok: false, status, error }.
 */
export async function fetchArtifactList(serverUrl, token) {
  const res = await request(serverUrl, token, '/api/artifacts');
  if (!res.ok) return res;
  const artifacts = await res.response.json().catch(() => null);
  if (!Array.isArray(artifacts)) return { ok: false, status: res.response.status, error: 'artifacts server answered no artifact list' };
  return { ok: true, artifacts };
}
