/**
 * The artifacts server's REST API, as one account sees it: every request carries the account's
 * token (printed by `artifacts user add <name>`) as `Authorization: Bearer`. The server answers
 * 404 alike to an unknown slug, a missing or unknown token and a refused Host header, so a 404
 * does not tell which.
 */

const TIMEOUT_MS = 10_000;

// → { ok: true, response } or { ok: false, status, error, details } (`status` null when the server
// could not be reached). `details` is the JSON body of a refusal: the server explains a refused
// write there (409: the current `version`, 422: the `edit` that failed and its `matches`).
async function request(serverUrl, token, path, { method = 'GET', body } = {}) {
  const url = `${String(serverUrl).replace(/\/+$/, '')}${path}`;
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      // A redirect would carry the request elsewhere: it is reported, not followed.
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, status: null, error: `artifacts server unreachable at ${serverUrl}: ${err.cause?.message || err.message}` };
  }
  if (!response.ok) {
    const details = await response.json().catch(() => null);
    const error = response.status === 404 ? 'not found, or the token was refused'
      : typeof details?.error === 'string' ? details.error : `artifacts server answered HTTP ${response.status}`;
    return { ok: false, status: response.status, error, details };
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

/**
 * The artifact `slug` as JSON, with the version of its content (the `baseVersion` of an edit) →
 * { ok: true, artifact: { slug, type, content, version, … } } or { ok: false, status, error }.
 * A Markdown one also has its `blocks` (lib/markdown-blocks.js) and the `blockTypes` they can be
 * converted to, unless the server is older than these.
 * Text only: an image's bytes do not survive JSON, `fetchArtifactRaw` serves them.
 * With `elementIds`, the elements of an HTML page carry the ids `moveArtifactElement` takes: for
 * display only. A server from before moves ignores it.
 */
export async function fetchArtifact(serverUrl, token, slug, { elementIds = false } = {}) {
  const res = await request(serverUrl, token, `/api/artifacts/${encodeURIComponent(slug)}${elementIds ? '?elementIds=1' : ''}`);
  if (!res.ok) return res;
  const artifact = await res.response.json().catch(() => null);
  if (typeof artifact?.content !== 'string' || !Number.isInteger(artifact.version) || typeof artifact.type !== 'string') {
    return { ok: false, status: res.response.status, error: 'artifacts server answered no artifact' };
  }
  return { ok: true, artifact };
}

/**
 * Every version of `slug`, newest first, the current one included →
 * { ok: true, version, history: [{ version, at, by, restoredFrom?, change }] } or
 * { ok: false, status, error }. `version` is the current one; `change` is { before, after }, the
 * words replaced, or null. An artifacts server from before this route answers 404.
 */
export async function fetchArtifactHistory(serverUrl, token, slug) {
  const res = await request(serverUrl, token, `/api/artifacts/${encodeURIComponent(slug)}/history`);
  if (!res.ok) return res;
  const answer = await res.response.json().catch(() => null);
  if (!Number.isInteger(answer?.version) || !Array.isArray(answer.history)) {
    return { ok: false, status: res.response.status, error: 'artifacts server answered no history' };
  }
  return { ok: true, version: answer.version, history: answer.history };
}

// The edit routes answer the new current version: the `baseVersion` of the next edit.
async function write(serverUrl, token, method, path, body) {
  const res = await request(serverUrl, token, path, { method, body });
  if (!res.ok) return res;
  const answer = await res.response.json().catch(() => null);
  if (!Number.isInteger(answer?.version)) return { ok: false, status: res.response.status, error: 'artifacts server answered no version' };
  return { ok: true, version: answer.version };
}

/**
 * Edits the visible text of the HTML or SVG artifact `slug`, as it was at `baseVersion` →
 * { ok: true, version } or { ok: false, status, error, details }.
 * @param {{ baseVersion: number, edits: { oldText: string, newText: string, occurrence?: number }[] }} edit
 */
export function editArtifactText(serverUrl, token, slug, { baseVersion, edits }) {
  return write(serverUrl, token, 'PATCH', `/api/artifacts/${encodeURIComponent(slug)}`, { baseVersion, edits });
}

/**
 * Moves an element of the HTML artifact `slug` before or after another one → like editArtifactText.
 * @param {{ baseVersion: number, move: { element: number, before?: number, after?: number } }} edit
 */
export function moveArtifactElement(serverUrl, token, slug, { baseVersion, move }) {
  return write(serverUrl, token, 'PATCH', `/api/artifacts/${encodeURIComponent(slug)}`, { baseVersion, move });
}

/** Replaces the whole content of `slug`, as it was at `baseVersion` → like editArtifactText. */
export function replaceArtifactContent(serverUrl, token, slug, { baseVersion, content }) {
  return write(serverUrl, token, 'PUT', `/api/artifacts/${encodeURIComponent(slug)}`, { baseVersion, content });
}

/**
 * Changes the type of a block of the Markdown artifact `slug`, as it was at `baseVersion` → like
 * editArtifactText. `id` and `type` are among the `blocks` and `blockTypes` fetchArtifact returned.
 */
export function convertArtifactBlock(serverUrl, token, slug, { baseVersion, id, type }) {
  return write(serverUrl, token, 'PATCH', `/api/artifacts/${encodeURIComponent(slug)}`, { baseVersion, blocks: [{ id, type }] });
}

/** Restores the saved `version` of `slug`, whose current version is `baseVersion` → like editArtifactText. */
export function restoreArtifactVersion(serverUrl, token, slug, { version, baseVersion }) {
  return write(serverUrl, token, 'POST', `/api/artifacts/${encodeURIComponent(slug)}/restore`, { version, baseVersion });
}
