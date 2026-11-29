/*
 * The hub end of the tunnel ("passerelle"): a node opens an SSE channel to the hub
 * (GET /api/hub/tunnel), the hub pushes the requests it wants the node to serve down that channel,
 * and the node posts each response back (POST /api/hub/tunnel/<reqId>, body streamed). The protocol
 * is described in modules/hub/README.md.
 *
 * createTunnelHub() knows nothing about the registry or SvelteKit: it takes WHATWG Requests and
 * returns Responses, and asks `verify(request)` who is calling (the node entry, or null). nodes.js
 * makes the one instance the routes use; the tests mount it on plain node:http servers.
 *
 *   request(nodeId, method, path, { headers, body, signal }) → Promise<Response>
 *     The Response streams the node's body as it arrives (an SSE stream stays open). It never
 *     rejects except on the caller's own abort (AbortError, like fetch): no channel → 502 "node
 *     offline", no first byte within `firstByteMs` → 504, channel dropped before the response
 *     started → 502.
 */
import { randomBytes } from 'node:crypto';

const PROTOCOL = '1';
const PING_MS = 15_000;
const FIRST_BYTE_MS = 30_000;
// Request bodies up to this size travel inline (base64) in the `req` event; bigger ones are
// fetched by the node from GET /api/hub/tunnel/<reqId>/body.
const INLINE_BODY_MAX = 64 * 1024;
// Chunked fallback: how much the hub buffers for a slow reader before it holds the node's next POST.
const CHUNK_HIGH_WATER = 1024 * 1024;
// How long the hub drains a cancelled streamed response before cutting its connection.
const DRAIN_MS = 10_000;
const NULL_BODY = new Set([101, 103, 204, 205, 304]);
// Never relayed from the node's response: hop-by-hop, the encoding the node's fetch already undid,
// and the node's cookies (they mean nothing on the hub's origin).
const DROP_RESPONSE_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'trailers',
  'transfer-encoding', 'upgrade', 'content-encoding', 'content-length', 'set-cookie',
]);

const jsonResponse = (status, data, headers = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
});
const failure = (status, error) => jsonResponse(status, { ok: false, error });

function abortError(signal) {
  const r = signal?.reason;
  if (r instanceof Error) return r;
  const e = new Error('This operation was aborted');
  e.name = 'AbortError';
  return e;
}

function clampStatus(v) {
  const n = parseInt(v, 10);
  return n >= 200 && n <= 599 ? n : 502;
}

// The node's response headers as the hub relays them.
function relayHeaders(raw) {
  const out = new Headers();
  let obj;
  try { obj = JSON.parse(raw || '{}'); } catch (_) { obj = {}; }
  const entries = Array.isArray(obj) ? obj : Object.entries(obj && typeof obj === 'object' ? obj : {});
  for (const [k, v] of entries) {
    const name = String(k).toLowerCase();
    if (DROP_RESPONSE_HEADERS.has(name)) continue;
    try { out.append(name, String(v)); } catch (_) { /* invalid header: dropped */ }
  }
  return out;
}

// A request body as bytes (string, Buffer/typed array, ArrayBuffer, Blob or stream), or null.
async function bodyBytes(body) {
  if (body == null) return null;
  if (typeof body === 'string') return Buffer.from(body);
  if (Buffer.isBuffer(body)) return body;
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  return Buffer.from(await new Response(body).arrayBuffer());
}

function plainHeaders(h) {
  if (!h) return {};
  if (typeof h.entries === 'function' && !Array.isArray(h)) return Object.fromEntries(h.entries());
  if (Array.isArray(h)) return Object.fromEntries(h);
  return { ...h };
}

const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

export function createTunnelHub({
  verify,
  onConnect = () => {},
  onDisconnect = () => {},
  onContact = () => {},
  firstByteMs = FIRST_BYTE_MS,
  pingMs = PING_MS,
  inlineBodyMax = INLINE_BODY_MAX,
} = {}) {
  if (typeof verify !== 'function') throw new Error('createTunnelHub: verify(request) is required');
  const encoder = new TextEncoder();
  const channels = new Map(); // nodeId → channel
  const pending = new Map();  // reqId → pending request
  let closed = false;

  // ─── channels ──────────────────────────────────────────────────────────────────────────

  function send(ch, event, data) {
    if (!ch || ch.closed) return false;
    try { ch.controller.enqueue(encoder.encode(sse(event, data))); return true; } catch (_) { dropChannel(ch); return false; }
  }

  const sendTo = (nodeId, event, data) => send(channels.get(nodeId), event, data);

  // A channel ends: the node went away, was replaced by a newer channel, or the hub stopped.
  function dropChannel(ch, why = 'node offline') {
    if (ch.closed) return;
    ch.closed = true;
    clearInterval(ch.ping);
    try { ch.controller.close(); } catch (_) { /* already closed */ }
    if (channels.get(ch.nodeId) === ch) channels.delete(ch.nodeId);
    for (const p of [...pending.values()]) {
      if (p.channel !== ch) continue;
      // Not started yet: it can no longer be answered. Started in chunked mode: there is no
      // connection left to carry the rest. A streamed response lives on its own POST and goes on.
      if (!p.started) settle(p, failure(502, why));
      else if (p.mode === 'chunk') abortStream(p, new Error(why));
    }
    if (!channels.has(ch.nodeId)) onDisconnect(ch.nodeId);
  }

  function hasChannel(nodeId) {
    return channels.has(nodeId);
  }

  function closeChannel(nodeId, why) {
    const ch = channels.get(nodeId);
    if (ch) dropChannel(ch, why);
  }

  function close(why = 'hub stopped') {
    closed = true;
    for (const ch of [...channels.values()]) dropChannel(ch, why);
    for (const p of [...pending.values()]) {
      if (!p.started) settle(p, failure(502, why));
      else abortStream(p, new Error(why), true);
    }
  }

  // ─── who is calling ────────────────────────────────────────────────────────────────────

  async function caller(request) {
    if (closed) return { error: failure(503, 'the hub is not running') };
    let node = null;
    try { node = await verify(request); } catch (_) { node = null; }
    if (!node) return { error: failure(401, 'node authentication required') };
    const claimed = request.headers.get('x-hooked-node');
    if (claimed && claimed !== node.id) return { error: failure(403, 'this token belongs to another node') };
    return { node };
  }

  // ─── GET /api/hub/tunnel: the channel ──────────────────────────────────────────────────

  async function handleTunnel(request) {
    const { node, error } = await caller(request);
    if (error) return error;
    if (!request.headers.get('x-hooked-node')) return failure(400, 'X-Hooked-Node is required');
    const protocol = request.headers.get('x-hooked-tunnel') || PROTOCOL;
    const version = request.headers.get('x-hooked-version') || null;
    if (protocol !== PROTOCOL) {
      onConnect(node.id, { version, compatible: false });
      return failure(409, `tunnel protocol ${protocol} is not supported (this hub speaks ${PROTOCOL})`);
    }
    const old = channels.get(node.id);
    const ch = { nodeId: node.id, controller: null, closed: false, ping: null };
    const stream = new ReadableStream({
      start(controller) {
        ch.controller = controller;
        controller.enqueue(encoder.encode(': hooked tunnel\n\n' + sse('hello', { protocol: PROTOCOL, ping: pingMs })));
      },
      cancel() { dropChannel(ch); },
    });
    ch.ping = setInterval(() => send(ch, 'ping', { t: Date.now() }), pingMs);
    ch.ping.unref?.();
    // One channel per node: the newer one wins (set first, so dropping the old one is not seen as
    // the node going offline).
    channels.set(node.id, ch);
    if (old) dropChannel(old, 'replaced by a newer channel');
    onConnect(node.id, { version, compatible: true });
    return new Response(stream, {
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' },
    });
  }

  // ─── the hub's requests ────────────────────────────────────────────────────────────────

  function settle(p, response) {
    if (p.settled) return;
    p.settled = true;
    clearTimeout(p.timer);
    // A started response keeps listening: aborting the caller's signal still cancels its stream.
    if (!p.started) {
      p.signal?.removeEventListener('abort', p.onAbort);
      pending.delete(p.reqId);
    }
    p.resolve(response);
  }

  function finish(p) {
    clearTimeout(p.timer);
    p.signal?.removeEventListener('abort', p.onAbort);
    pending.delete(p.reqId);
    if (p.done) { const d = p.done; p.done = null; d(); }
  }

  // A streamed upload the caller no longer wants. Cutting its connection would race the `cancel`
  // event (the node would take the cut for a broken upload), so the hub reads and drops the rest
  // until the node, told by `cancel`, stops sending; it only cuts after DRAIN_MS.
  function release(reader, hard) {
    if (!reader) return;
    if (hard) { reader.cancel().catch(() => {}); return; }
    const t = setTimeout(() => reader.cancel().catch(() => {}), DRAIN_MS);
    t.unref?.();
    (async () => {
      try { for (;;) { const { done } = await reader.read(); if (done) break; } } catch (_) { /* cut */ }
      clearTimeout(t);
    })();
  }

  function abortStream(p, err, hard = false) {
    try { p.controller?.error(err); } catch (_) { /* already closed */ }
    release(p.reader, hard);
    p.reader = null;
    if (p.drain) { const d = p.drain; p.drain = null; d(); }
    finish(p);
  }

  function request(nodeId, method, path, { headers, body, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(abortError(signal));
      const ch = channels.get(nodeId);
      if (!ch) return resolve(failure(502, 'node offline'));
      const reqId = randomBytes(16).toString('hex');
      const p = {
        reqId, nodeId, channel: ch, resolve, signal, settled: false, started: false, mode: null,
        timer: null, body: null, controller: null, reader: null, drain: null, done: null, seq: 0, onAbort: null,
      };
      p.onAbort = () => {
        sendTo(nodeId, 'cancel', { reqId });
        if (!p.started) {
          p.settled = true;
          clearTimeout(p.timer);
          pending.delete(reqId);
          reject(abortError(signal));
        } else {
          abortStream(p, abortError(signal));
        }
      };
      signal?.addEventListener('abort', p.onAbort, { once: true });
      pending.set(reqId, p);
      p.timer = setTimeout(() => {
        sendTo(nodeId, 'cancel', { reqId });
        settle(p, failure(504, `node ${nodeId} did not answer within ${Math.round(firstByteMs / 1000)} s`));
      }, firstByteMs);
      p.timer.unref?.();
      bodyBytes(body).then((bytes) => {
        if (p.settled) return;
        const ev = { reqId, method: String(method || 'GET').toUpperCase(), path: String(path), headers: plainHeaders(headers) };
        if (bytes && bytes.length) {
          if (bytes.length <= inlineBodyMax) ev.body = bytes.toString('base64');
          else { p.body = bytes; ev.bodySize = bytes.length; }
        }
        if (!send(ch, 'req', ev)) settle(p, failure(502, 'node offline'));
      }, (e) => settle(p, failure(400, `unreadable request body: ${e?.message || e}`)));
    });
  }

  // The pending request a node may act on, or an error Response.
  async function ownPending(request, reqId) {
    const { node, error } = await caller(request);
    if (error) return { error };
    const p = pending.get(reqId);
    if (!p || p.nodeId !== node.id) return { error: failure(404, 'no such request (cancelled or timed out)') };
    onContact(node.id);
    return { p };
  }

  // GET /api/hub/tunnel/<reqId>/body: a request body too big to travel in the `req` event.
  async function handleBody(request, reqId) {
    const { p, error } = await ownPending(request, reqId);
    if (error) return error;
    if (!p.body) return failure(404, 'this request has no pending body');
    const bytes = p.body;
    p.body = null;
    return new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length) } });
  }

  // POST /api/hub/tunnel/<reqId>: the node's response, body streamed. The POST stays open as long as
  // the body flows to the caller (an SSE stream: for its whole life).
  async function handleResponse(request, reqId) {
    const { p, error } = await ownPending(request, reqId);
    if (error) return error;
    if (p.started || p.settled) return failure(409, 'this request already has a response');
    p.started = true;
    p.mode = 'stream';
    const status = clampStatus(request.headers.get('x-hooked-status'));
    const headers = relayHeaders(request.headers.get('x-hooked-headers'));
    const finished = new Promise((r) => { p.done = r; });
    const reader = request.body && !NULL_BODY.has(status) ? request.body.getReader() : null;
    p.reader = reader;
    if (!reader) {
      settle(p, new Response(null, { status, headers }));
      try { await request.body?.cancel(); } catch (_) { /* nothing to drain */ }
      finish(p);
      return jsonResponse(200, { ok: true });
    }
    let canceled = false;
    const stream = new ReadableStream({
      start(c) { p.controller = c; },
      async pull(c) {
        try {
          const { done, value } = await reader.read();
          if (done) { c.close(); finish(p); } else c.enqueue(value);
        } catch (e) {
          try { c.error(e); } catch (_) { /* already errored */ }
          finish(p);
        }
      },
      cancel() {
        canceled = true;
        sendTo(p.nodeId, 'cancel', { reqId });
        release(reader, false);
        p.reader = null;
        finish(p);
      },
    }, { highWaterMark: 0 });
    settle(p, new Response(stream, { status, headers }));
    await finished;
    return jsonResponse(200, { ok: !canceled, canceled });
  }

  // POST /api/hub/tunnel/<reqId>/chunk?seq=n[&end=1]: the fallback when streamed uploads do not get
  // through (a buffering proxy, a runtime without duplex streaming). seq 0 carries the status and
  // headers; the node sends the chunks one after the other.
  async function handleChunk(request, reqId, searchParams) {
    const { p, error } = await ownPending(request, reqId);
    if (error) return error;
    const seq = parseInt(searchParams.get('seq'), 10);
    const end = searchParams.get('end') === '1';
    if (seq !== p.seq) return failure(409, `expected chunk ${p.seq}, got ${searchParams.get('seq')}`);
    if (seq === 0) {
      if (p.started || p.settled) return failure(409, 'this request already has a response');
      p.started = true;
      p.mode = 'chunk';
      const status = clampStatus(request.headers.get('x-hooked-status'));
      const headers = relayHeaders(request.headers.get('x-hooked-headers'));
      if (NULL_BODY.has(status)) {
        settle(p, new Response(null, { status, headers }));
        finish(p);
        return jsonResponse(200, { ok: true, end: true });
      }
      const stream = new ReadableStream({
        start(c) { p.controller = c; },
        pull() { if (p.drain) { const d = p.drain; p.drain = null; d(); } },
        cancel() {
          p.canceled = true;
          sendTo(p.nodeId, 'cancel', { reqId });
          if (p.drain) { const d = p.drain; p.drain = null; d(); }
          finish(p);
        },
      }, new ByteLengthQueuingStrategy({ highWaterMark: CHUNK_HIGH_WATER }));
      settle(p, new Response(stream, { status, headers }));
    }
    p.seq++;
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (p.canceled || !pending.has(reqId)) return failure(410, 'the reader went away');
    try {
      if (bytes.length) p.controller.enqueue(bytes);
      if (end) { p.controller.close(); finish(p); return jsonResponse(200, { ok: true, end: true }); }
    } catch (_) {
      finish(p);
      return failure(410, 'the reader went away');
    }
    // Backpressure: hold this POST while the reader is behind, so the node waits before the next one.
    while (pending.has(reqId) && p.controller.desiredSize <= 0) await new Promise((r) => { p.drain = r; });
    if (p.canceled || !pending.has(reqId)) return failure(410, 'the reader went away');
    return jsonResponse(200, { ok: true });
  }

  // POST /api/hub/tunnel/probe: does a streamed upload reach the hub as it is sent? On the first
  // byte the hub says so on the channel (`probe`); the node only sends the rest once it heard it. A
  // proxy that buffers the whole body never lets that first byte through, and the node falls back
  // to chunks.
  async function handleProbe(request) {
    const { node, error } = await caller(request);
    if (error) return error;
    const id = String(request.headers.get('x-hooked-probe') || '').slice(0, 64);
    if (!request.body) return failure(400, 'empty probe');
    const reader = request.body.getReader();
    let bytes = 0;
    let told = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        if (!told) { told = true; sendTo(node.id, 'probe', { id }); }
      }
    } catch (_) { /* the node gave up */ }
    return jsonResponse(200, { ok: true, bytes });
  }

  return {
    handleTunnel, handleResponse, handleBody, handleChunk, handleProbe,
    request, hasChannel, closeChannel, close,
    pendingCount: () => pending.size,
  };
}

export { PROTOCOL, INLINE_BODY_MAX, relayHeaders };
