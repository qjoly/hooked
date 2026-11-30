/*
 * The node end of the tunnel: an outbound SSE channel to the hub (GET {hub}/api/hub/tunnel), the
 * requests the hub pushes down it served by this hooked's own API, and each response posted back
 * (POST {hub}/api/hub/tunnel/<reqId>, body streamed). Protocol: extensions/hub/README.md.
 *
 * createTunnelClient() takes everything it needs as arguments (fetch included), so the tests run it
 * against plain node:http servers; the module lifecycle (index.js) builds it from hub.json.
 *
 *   start()   connect, and reconnect with backoff (1 s → 60 s, jittered) until stop()
 *   stop()    close the channel, abort every request in flight
 *   status()  { url, status: 'connecting'|'connected'|'disconnected'|'refused'|'stopped', lastContact, error, upload }
 */
import { randomBytes } from 'node:crypto';
import { nextDelay } from './backoff.js';
import { checkRequest, checkBody, forwardHeaders, responseHeaders } from './filter.js';

const PROTOCOL = '1';
// No byte from the hub for this long (it pings every 15 s): the channel is dead, reconnect.
const WATCHDOG_MS = 45_000;
const PROBE_TIMEOUT_MS = 5_000;
const EMPTY = new Uint8Array(0);

// JSON that fits in an HTTP header (latin1): non-ASCII escaped.
const asciiJson = (v) => JSON.stringify(v).replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

const jsonResponse = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
    signal?.addEventListener('abort', done, { once: true });
  });
}

// Reads an SSE body, calling onEvent(name, data) per event (data parsed as JSON) and onBytes() on
// every chunk (the watchdog). Resolves when the stream ends.
async function readEvents(body, onEvent, onBytes) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    onBytes();
    buf += decoder.decode(value, { stream: true }).replace(/\r/g, '');
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let event = 'message';
      const data = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (!data.length) continue;
      let parsed;
      try { parsed = JSON.parse(data.join('\n')); } catch (_) { continue; }
      onEvent(event, parsed);
    }
  }
}

// The URLs to try for this hooked's own server: the configured one, then, for `localhost`, the
// IPv4 and IPv6 loopback addresses on the same port.
export function localCandidates(localUrl) {
  const base = String(localUrl).replace(/\/+$/, '');
  let u;
  try { u = new URL(base); } catch (_) { return [base]; }
  if (u.hostname !== 'localhost') return [base];
  const swap = (h) => { const x = new URL(base); x.hostname = h; return x.toString().replace(/\/+$/, ''); };
  return [base, swap('127.0.0.1'), swap('[::1]')];
}

export function createTunnelClient({
  hubUrl, nodeId, token, version = null,
  localUrl, localToken = () => null,
  allow = {}, driveOn = () => false,
  fetch: f = globalThis.fetch,
  log = console,
  upload = 'auto', // 'auto' (probe) | 'stream' | 'chunk'
  watchdogMs = WATCHDOG_MS,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
  backoff = {},
} = {}) {
  const hub = String(hubUrl).replace(/\/+$/, '');
  const local = String(localUrl).replace(/\/+$/, '');
  // `localhost` may resolve to an address family this server does not listen on (Vite dev listens
  // on [::1] only, `node build` on 127.0.0.1): try the loopback addresses in turn on a refused
  // connection, and keep the one that answered.
  const localBases = localCandidates(local);
  let localBase = localBases[0];
  const auth = { Authorization: `Bearer ${token}`, 'X-Hooked-Node': nodeId };
  const state = { status: 'stopped', lastContact: null, error: null, upload: upload === 'auto' ? null : upload };
  const inflight = new Map(); // reqId → AbortController
  const probes = new Map();   // probe id → resolve
  let running = false;
  let stopper = null;         // AbortController for the whole client
  let channel = null;         // AbortController of the current channel
  let uploadReady = Promise.resolve();
  let lastLogged = '';

  const contact = () => { state.lastContact = Date.now(); };
  function note(msg) {
    state.error = msg;
    if (msg && msg !== lastLogged) log.warn?.(`[hooked] node tunnel to ${hub}: ${msg}`);
    lastLogged = msg || '';
  }

  // ─── upload mode ───────────────────────────────────────────────────────────────────────

  // Does a streamed POST reach the hub as it is written? Send one byte, wait for the hub to say it
  // got it (`probe` on the channel), then the second. A buffering proxy holds the first byte, the
  // wait times out, and responses go up in chunks instead.
  async function probe() {
    const id = randomBytes(8).toString('hex');
    const heard = new Promise((r) => probes.set(id, r));
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), probeTimeoutMs);
    let sent = 0;
    const body = new ReadableStream({
      async pull(c) {
        if (sent === 0) { sent++; c.enqueue(new Uint8Array([97])); return; }
        await Promise.race([heard, new Promise((r) => ac.signal.addEventListener('abort', r, { once: true }))]);
        if (ac.signal.aborted) { c.error(new Error('probe not heard')); return; }
        c.enqueue(new Uint8Array([98]));
        c.close();
      },
    }, { highWaterMark: 0 });
    try {
      const r = await f(`${hub}/api/hub/tunnel/probe`, {
        method: 'POST', headers: { ...auth, 'X-Hooked-Probe': id, 'Content-Type': 'application/octet-stream' },
        body, duplex: 'half', signal: ac.signal,
      });
      const d = await r.json().catch(() => ({}));
      return r.ok && d.bytes === 2 ? 'stream' : 'chunk';
    } catch (_) {
      return 'chunk';
    } finally {
      clearTimeout(timer);
      probes.delete(id);
    }
  }

  // ─── responses ─────────────────────────────────────────────────────────────────────────

  async function postStream(reqId, res, headers, signal) {
    const r = await f(`${hub}/api/hub/tunnel/${reqId}`, {
      method: 'POST', headers, body: res.body ?? EMPTY, duplex: 'half', signal,
    });
    await r.body?.cancel().catch(() => {});
  }

  async function postChunks(reqId, res, headers, signal) {
    let seq = 0;
    const post = async (bytes, end) => {
      const r = await f(`${hub}/api/hub/tunnel/${reqId}/chunk?seq=${seq}${end ? '&end=1' : ''}`, {
        method: 'POST', headers: seq === 0 ? headers : { ...auth, 'Content-Type': 'application/octet-stream' }, body: bytes, signal,
      });
      seq++;
      await r.body?.cancel().catch(() => {});
      return r.ok;
    };
    const reader = res.body?.getReader();
    if (!reader) return void (await post(EMPTY, true));
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return void (await post(EMPTY, true));
        if (!(await post(value, false))) return; // the hub's reader went away
      }
    } finally {
      reader.cancel().catch(() => {});
    }
  }

  async function postResponse(reqId, res, signal) {
    const headers = {
      ...auth,
      'Content-Type': 'application/octet-stream',
      'X-Hooked-Status': String(res.status),
      'X-Hooked-Headers': asciiJson(responseHeaders(res.headers)),
    };
    if (state.upload !== 'chunk') {
      try { return await postStream(reqId, res, headers, signal); } catch (e) {
        if (signal.aborted) return;
        // The body went with the failed attempt: say so in chunks, and use chunks from now on.
        note(`streamed response failed (${e?.cause?.code || e?.cause?.message || e?.message || e}), switching to chunked uploads`);
        state.upload = 'chunk';
        return postChunks(reqId, jsonResponse(502, { ok: false, error: 'the node could not stream its response' }), { ...headers, 'X-Hooked-Status': '502', 'X-Hooked-Headers': asciiJson([['content-type', 'application/json']]) }, signal);
      }
    }
    return postChunks(reqId, res, headers, signal);
  }

  // ─── requests ──────────────────────────────────────────────────────────────────────────

  async function serve(ev) {
    const reqId = String(ev?.reqId || '');
    if (!/^[0-9a-f]{8,64}$/.test(reqId) || inflight.has(reqId)) return;
    const ac = new AbortController();
    inflight.set(reqId, ac);
    const signal = ac.signal;
    try {
      await uploadReady;
      const method = String(ev.method || 'GET').toUpperCase();
      const opts = { allow, drive: !!driveOn() };
      let refusal = checkRequest({ method, path: ev.path }, opts);
      let body = null;
      if (!refusal && ev.body) body = Buffer.from(String(ev.body), 'base64');
      else if (!refusal && ev.bodySize) {
        const r = await f(`${hub}/api/hub/tunnel/${reqId}/body`, { headers: auth, signal });
        if (!r.ok) { await r.body?.cancel().catch(() => {}); return; }
        body = Buffer.from(await r.arrayBuffer());
      }
      if (!refusal) refusal = checkBody(body, { ...opts, path: ev.path });
      let res;
      if (refusal) {
        res = jsonResponse(refusal.status, { ok: false, error: refusal.error });
      } else {
        const lt = localToken();
        try {
          const init = {
            method,
            headers: { ...forwardHeaders(ev.headers), ...(lt ? { authorization: `Bearer ${lt}` } : {}), 'x-hooked-via': 'hub' },
            body: body && method !== 'GET' && method !== 'HEAD' ? body : undefined,
            redirect: 'manual',
            signal,
          };
          const order = [localBase, ...localBases.filter((b) => b !== localBase)];
          for (let i = 0; ; i++) {
            try {
              res = await f(order[i] + ev.path, init);
              localBase = order[i];
              break;
            } catch (e) {
              const code = e?.cause?.code || e?.code;
              if (signal.aborted || i === order.length - 1 || (code !== 'ECONNREFUSED' && code !== 'EADDRNOTAVAIL')) throw e;
            }
          }
        } catch (e) {
          if (signal.aborted) return;
          res = jsonResponse(502, { ok: false, error: `the node could not reach its own server: ${e?.cause?.code || e?.cause?.message || e?.message || e}` });
        }
      }
      if (signal.aborted) { await res.body?.cancel().catch(() => {}); return; }
      await postResponse(reqId, res, signal);
      contact();
    } catch (e) {
      if (!signal.aborted) note(`request ${ev?.method} ${ev?.path} failed: ${e?.cause?.code || e?.cause?.message || e?.message || e}`);
    } finally {
      inflight.delete(reqId);
      // Whatever ended the relay (done, cancelled, upload failed), the local request goes with it.
      ac.abort();
    }
  }

  function onEvent(name, data) {
    contact();
    if (name === 'req') serve(data);
    else if (name === 'cancel') inflight.get(String(data?.reqId))?.abort();
    else if (name === 'probe') probes.get(String(data?.id))?.();
  }

  // ─── the channel ───────────────────────────────────────────────────────────────────────

  async function connectOnce() {
    const ac = new AbortController();
    channel = ac;
    const onStop = () => ac.abort();
    stopper.signal.addEventListener('abort', onStop, { once: true });
    let watchdog = null;
    const kick = () => { clearTimeout(watchdog); watchdog = setTimeout(() => ac.abort(new Error('no ping from the hub')), watchdogMs); watchdog.unref?.(); };
    try {
      state.status = 'connecting';
      kick();
      const res = await f(`${hub}/api/hub/tunnel`, {
        headers: { ...auth, Accept: 'text/event-stream', 'X-Hooked-Tunnel': PROTOCOL, ...(version ? { 'X-Hooked-Version': version } : {}) },
        signal: ac.signal,
      });
      if (!res.ok || !/text\/event-stream/.test(res.headers.get('content-type') || '')) {
        const d = await res.json().catch(() => ({}));
        state.status = res.status === 401 || res.status === 403 || res.status === 409 ? 'refused' : 'disconnected';
        note(`the hub answered ${res.status}${d.error ? ': ' + d.error : ''}`);
        return false;
      }
      state.status = 'connected';
      contact();
      note(null);
      if (upload === 'auto') uploadReady = probe().then((m) => { state.upload = m; });
      await readEvents(res.body, onEvent, kick);
      if (running) note('the hub closed the channel');
      return true;
    } catch (e) {
      if (running) note(ac.signal.reason?.message || `cannot reach the hub: ${e?.cause?.code || e?.cause?.message || e?.message || e}`);
      return state.status === 'connected';
    } finally {
      clearTimeout(watchdog);
      stopper.signal.removeEventListener('abort', onStop);
      ac.abort();
      if (channel === ac) channel = null;
      if (running) state.status = state.status === 'refused' ? 'refused' : 'disconnected';
    }
  }

  async function loop() {
    let attempt = 0;
    while (running) {
      const wasConnected = await connectOnce();
      if (!running) break;
      if (wasConnected) attempt = 0;
      await sleep(nextDelay(attempt++, backoff), stopper.signal);
    }
  }

  function start() {
    if (running) return;
    running = true;
    stopper = new AbortController();
    loop();
  }

  function stop() {
    if (!running) return;
    running = false;
    state.status = 'stopped';
    stopper.abort();
    channel?.abort();
    for (const ac of inflight.values()) ac.abort();
    inflight.clear();
  }

  function status() {
    return {
      url: hub,
      status: state.status,
      lastContact: state.lastContact ? new Date(state.lastContact).toISOString() : null,
      error: state.error,
      upload: state.upload,
    };
  }

  return { start, stop, status, inflightCount: () => inflight.size };
}

export { readEvents, asciiJson };
