/*
 * Transports: how the hub sends an HTTP request to a node's own API. Same shape whatever the way
 * the node is reached, so the aggregation and the proxy never know which one they hold:
 *
 *   { mode, request(method, path, { headers, body, signal }) → Promise<Response>, status() }
 *
 * The Response is a WHATWG Response whose body streams (an SSE stream works through it).
 *
 *   - tunnel: the node keeps an outbound channel open to the hub (tunnelHub.js). The default.
 *   - direct: the hub calls the node's URL with the hub→node token the node chose at enrolment
 *     (optional; the node must run with auth on, modules/node/server/direct.js).
 *
 * Both behave the same for the caller: request() never rejects except on the caller's own abort
 * (AbortError, like fetch); node unreachable → 502, no response within 30 s → 504.
 */
import { DROP_REQUEST_HEADERS, DROP_RESPONSE_HEADERS } from '#server/relayPolicy.js';

const FIRST_BYTE_MS = 30_000;
const PROBE_TIMEOUT_MS = 10_000;
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

const failure = (status, error) => new Response(JSON.stringify({ ok: false, error }), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});

function abortError(signal) {
  const r = signal?.reason;
  if (r instanceof Error) return r;
  const e = new Error('This operation was aborted');
  e.name = 'AbortError';
  return e;
}

function headerPairs(h) {
  if (!h) return [];
  if (typeof h.entries === 'function' && !Array.isArray(h)) return [...h.entries()];
  if (Array.isArray(h)) return h;
  return Object.entries(h);
}

// The caller's headers as sent to a direct node (plain object), + the hub's bearer.
function directRequestHeaders(h, token) {
  const out = {};
  for (const [k, v] of headerPairs(h)) {
    const name = String(k).toLowerCase();
    if (DROP_REQUEST_HEADERS.has(name) || name.startsWith('x-hooked-')) continue;
    if (typeof v === 'string' || typeof v === 'number') out[name] = String(v);
  }
  out.authorization = `Bearer ${token}`;
  return out;
}

function directResponseHeaders(headers) {
  const out = new Headers();
  for (const [k, v] of headers) {
    if (DROP_RESPONSE_HEADERS.has(k.toLowerCase())) continue;
    try { out.append(k, v); } catch (_) { /* invalid header: dropped */ }
  }
  return out;
}

// A request body fetch accepts as is (a Node Buffer / typed array / string / Blob / stream).
function fetchBody(body) {
  if (body == null) return { body: undefined };
  if (typeof body === 'string' || body instanceof ArrayBuffer || ArrayBuffer.isView(body) || body instanceof Blob) return { body };
  if (typeof body.getReader === 'function') return { body, duplex: 'half' };
  // A Node stream or another async iterable: fetch streams it.
  if (typeof body[Symbol.asyncIterator] === 'function') return { body, duplex: 'half' };
  return { body: String(body) };
}

const netError = (e) => e?.cause?.code || e?.cause?.message || e?.message || String(e);

export function tunnelTransport(hub, id, status) {
  return {
    mode: 'tunnel',
    request: (method, path, opts = {}) => hub.request(id, method, path, opts),
    status,
  };
}

/**
 * The direct transport: `fetch(entry.url + path)` with `Authorization: Bearer <entry.token>`.
 *   entry: { id, url, token }; status: () => 'online'|'offline'|'incompatible'; onContact() on
 *   every response the node accepted (lastSeen).
 * The response body streams both ways (`duplex: 'half'` for a streamed request body); the 30 s
 * timer only runs until the response headers arrive; the caller's abort cancels the request and,
 * once started, the response body.
 */
export function directTransport(entry, status, { fetch: f = globalThis.fetch, firstByteMs = FIRST_BYTE_MS, onContact = () => {} } = {}) {
  const base = String(entry.url).replace(/\/+$/, '');
  return {
    mode: 'direct',
    status,
    async request(method, path, { headers, body, signal } = {}) {
      if (signal?.aborted) throw abortError(signal);
      const ac = new AbortController();
      const onAbort = () => ac.abort(abortError(signal));
      signal?.addEventListener('abort', onAbort, { once: true });
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; ac.abort(new Error('first byte timeout')); }, firstByteMs);
      timer.unref?.();
      const m = String(method || 'GET').toUpperCase();
      let res;
      try {
        res = await f(base + String(path), {
          method: m,
          headers: directRequestHeaders(headers, entry.token),
          ...(m === 'GET' || m === 'HEAD' ? {} : fetchBody(body)),
          signal: ac.signal,
          redirect: 'manual',
        });
      } catch (e) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) throw abortError(signal);
        if (timedOut) return failure(504, `node ${entry.id} did not answer within ${Math.round(firstByteMs / 1000)} s`);
        return failure(502, `node ${entry.id} unreachable: ${netError(e)}`);
      }
      clearTimeout(timer);
      if (res.status !== 401 && res.status !== 403) onContact();
      const outHeaders = directResponseHeaders(res.headers);
      if (!res.body || NULL_BODY.has(res.status)) {
        signal?.removeEventListener('abort', onAbort);
        try { await res.body?.cancel(); } catch (_) { /* nothing to drain */ }
        return new Response(null, { status: res.status, headers: outHeaders });
      }
      // Relayed through our own stream so the caller's abort listener is released when it ends.
      const reader = res.body.getReader();
      const done = () => signal?.removeEventListener('abort', onAbort);
      const stream = new ReadableStream({
        async pull(c) {
          try {
            const { done: end, value } = await reader.read();
            if (end) { done(); c.close(); } else c.enqueue(value);
          } catch (e) {
            done();
            try { c.error(signal?.aborted ? abortError(signal) : e); } catch (_) { /* already errored */ }
          }
        },
        cancel() { done(); ac.abort(); reader.cancel().catch(() => {}); },
      }, { highWaterMark: 0 });
      return new Response(stream, { status: res.status, headers: outHeaders });
    },
  };
}

/**
 * One health poll of a direct node: GET {url}/api/node/info with its token.
 *   → { status: 'online', version } | { status: 'incompatible', error } | { status: 'offline', error }
 * Incompatible: the URL answers, with credentials accepted, but not as the enrolled hooked node
 * (no node-info object, or another node id) — the direct counterpart of a tunnel protocol mismatch.
 */
export async function probeDirect(entry, { fetch: f = globalThis.fetch, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const base = String(entry.url).replace(/\/+$/, '');
  let res;
  try {
    res = await f(`${base}/api/node/info`, {
      headers: { authorization: `Bearer ${entry.token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    });
  } catch (e) {
    return { status: 'offline', error: `unreachable: ${e?.name === 'TimeoutError' ? 'timed out' : netError(e)}` };
  }
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => {});
    return { status: 'offline', error: `the node refused the hub's token (${res.status})` };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { status: 'offline', error: `GET /api/node/info answered ${res.status}` };
  }
  let info;
  try { info = await res.json(); } catch (_) { info = null; }
  if (!info || typeof info !== 'object' || typeof info.id !== 'string' || !('version' in info)) {
    return { status: 'incompatible', error: 'the URL does not answer as a hooked node (/api/node/info)' };
  }
  if (info.id !== entry.id) return { status: 'incompatible', error: `the URL answers as node "${info.id}", not "${entry.id}"` };
  return { status: 'online', version: typeof info.version === 'string' ? info.version : null };
}

export { FIRST_BYTE_MS, directRequestHeaders };
