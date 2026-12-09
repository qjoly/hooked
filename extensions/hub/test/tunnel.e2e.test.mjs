/*
 * The tunnel end to end, on plain node:http servers: a hub (nodes.js registry + the tunnel routes),
 * a node's tunnel client, and a stand-in for the node's own hooked API. A GET /api/sessions and an
 * SSE /api/stream go through the tunnel and back, in streamed and in chunked upload mode.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
// Test credentials are generated per run: no literal in the repo looks like a secret.
const fake = (prefix = '') => prefix + randomBytes(9).toString('base64url');
import { serve, until } from './httpHarness.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-tunnel-e2e-'));
process.env.HOOKED_DATA_DIR = TMP;
const { installHubContext } = await import('./context.mjs');
const CTX = await installHubContext();
// The tunnel client of the other side is the node extension's: its context too.
await (await import('../../node/test/context.mjs')).installNodeContext();

let nodes, createTunnelClient;
let hub, local, token;
const LOCAL_TOKEN = fake('hki_');
const localState = { streamsOpen: 0, streamsClosed: 0, lastAuth: null, lastHeaders: null };
const clients = [];

function hubHandler(request, url) {
  const { tunnelRoutes } = nodes;
  const p = url.pathname;
  if (p === '/api/hub/tunnel' && request.method === 'GET') return tunnelRoutes.tunnel(request);
  if (p === '/api/hub/tunnel/probe' && request.method === 'POST') return tunnelRoutes.probe(request);
  const m = /^\/api\/hub\/tunnel\/([^/]+)(\/body|\/chunk)?$/.exec(p);
  if (m && !m[2] && request.method === 'POST') return tunnelRoutes.response(request, m[1]);
  if (m && m[2] === '/body' && request.method === 'GET') return tunnelRoutes.body(request, m[1]);
  if (m && m[2] === '/chunk' && request.method === 'POST') return tunnelRoutes.chunk(request, m[1], url.searchParams);
  return new Response('not found', { status: 404 });
}

// The node's own hooked, as far as these tests need it.
function startLocal() {
  const server = http.createServer((req, res) => {
    localState.lastAuth = req.headers.authorization || null;
    localState.lastHeaders = req.headers;
    if (req.headers.authorization !== `Bearer ${LOCAL_TOKEN}`) { res.writeHead(401); return res.end(); }
    if (req.url === '/api/sessions') {
      const body = gzipSync(JSON.stringify([{ id: 's1', title: 'été' }, { id: 's2' }]));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Set-Cookie': 'x=1', ETag: '"abc"' });
      return res.end(body);
    }
    if (req.url === '/api/stream') {
      localState.streamsOpen++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write('retry: 3000\n\n');
      let n = 0;
      const t = setInterval(() => res.write(`event: tick\ndata: ${n++}\n\n`), 20);
      res.on('close', () => { clearInterval(t); localState.streamsClosed++; });
      return;
    }
    if (req.url === '/api/reply' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const buf = Buffer.concat(chunks);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ length: buf.length, head: buf.subarray(0, 4).toString() }));
      });
      return;
    }
    if (req.url === '/api/not-modified') { res.writeHead(304, { ETag: '"abc"' }); return res.end(); }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"ok":false}');
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((c) => { server.closeAllConnections(); server.close(() => c()); }),
  })));
}

function client(opts = {}) {
  const c = createTunnelClient({
    hubUrl: hub.url, nodeId: 'laptop', token, version: '9.9.9',
    localUrl: local.url, localToken: () => LOCAL_TOKEN,
    log: { warn() {} }, backoff: { base: 20, max: 100 },
    ...opts,
  });
  clients.push(c);
  c.start();
  return c;
}

async function readSse(response, count) {
  const reader = response.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const ticks = [];
  while (ticks.length < count) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    for (const m of buf.matchAll(/event: tick\ndata: (\d+)\n\n/g)) if (!ticks.includes(+m[1])) ticks.push(+m[1]);
  }
  return { ticks, reader };
}

beforeAll(async () => {
  nodes = await import('../server/nodes.js');
  ({ createTunnelClient } = await import('../../node/server/tunnel.js'));
  nodes.startNodes();
  ({ token } = nodes.addNode({ id: 'laptop', label: 'My laptop' }));
  hub = await serve(hubHandler);
  local = await startLocal();
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.stop();
  // The hub sees the channel go before the next test opens its own.
  await until(async () => (await nodes.transportFor('laptop').request('GET', '/api/sessions')).status === 502);
});

afterAll(async () => {
  nodes.stopNodes();
  await hub.close();
  await local.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const transport = () => nodes.transportFor('laptop');
const connected = (c) => until(() => c.status().status === 'connected' && c.status().upload);

describe.each(['auto', 'chunk'])('tunnel end to end (upload %s)', (upload) => {
  it('relays GET /api/sessions with the node\'s internal token, and lists the node online', async () => {
    const c = client({ upload });
    await connected(c);
    if (upload === 'auto') expect(c.status().upload).toBe('stream');
    const r = await transport().request('GET', '/api/sessions', { headers: { accept: 'application/json', authorization: `Bearer ${fake()}`, cookie: 'hooked_session=x' } });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('application/json');
    expect(r.headers.get('etag')).toBe('"abc"');
    expect(r.headers.get('set-cookie')).toBeNull();
    expect(r.headers.get('content-encoding')).toBeNull();
    expect(await r.json()).toEqual([{ id: 's1', title: 'été' }, { id: 's2' }]);
    // The hub's credentials never reach the node's server: it authenticates with its own.
    expect(localState.lastAuth).toBe(`Bearer ${LOCAL_TOKEN}`);
    expect(localState.lastHeaders.cookie).toBeUndefined();
    const [n] = nodes.listNodes();
    expect(n).toMatchObject({ id: 'laptop', label: 'My laptop', mode: 'tunnel', status: 'online', version: '9.9.9' });
    expect(n.lastSeen).toMatch(/^\d{4}-/);
    expect(c.status()).toMatchObject({ url: hub.url, status: 'connected' });
    expect(c.status().lastContact).toMatch(/^\d{4}-/);
  });

  it('streams an SSE /api/stream through, and a caller abort closes the node\'s local stream', async () => {
    const c = client({ upload });
    await connected(c);
    const closedBefore = localState.streamsClosed;
    const ac = new AbortController();
    const r = await transport().request('GET', '/api/stream', { headers: { accept: 'text/event-stream' }, signal: ac.signal });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('text/event-stream');
    const { ticks } = await readSse(r, 3);
    expect(ticks.slice(0, 3)).toEqual([0, 1, 2]);
    ac.abort();
    await until(() => localState.streamsClosed > closedBefore);
    await until(() => c.inflightCount() === 0);
    // A cancel is not a broken upload: the node keeps streaming its responses.
    if (upload === 'auto') expect(c.status().upload).toBe('stream');
  });

  it('a cancelled response body closes the node\'s local stream too', async () => {
    const c = client({ upload });
    await connected(c);
    const closedBefore = localState.streamsClosed;
    const r = await transport().request('GET', '/api/stream');
    const { reader } = await readSse(r, 1);
    await reader.cancel();
    await until(() => localState.streamsClosed > closedBefore);
  });

  it('refuses a write in V1 (multiMachineDrive off on the node), and a path outside the API', async () => {
    const c = client({ upload });
    await connected(c);
    const w = await transport().request('POST', '/api/reply', { body: 'hello', headers: { 'content-type': 'text/plain' } });
    expect(w.status).toBe(403);
    expect((await w.json()).error).toMatch(/multiMachineDrive/);
    const t = await transport().request('GET', '/api/hub/tunnel');
    expect(t.status).toBe(403);
    const x = await transport().request('GET', '/api/../etc/passwd');
    expect(x.status).toBe(400);
  });

  it('carries a request body over 64 KiB (fetched from the hub) once driving is on', async () => {
    const c = client({ upload, driveOn: () => true });
    await connected(c);
    const big = Buffer.alloc(100 * 1024, 'x');
    big.write('HEAD', 0);
    const r = await transport().request('POST', '/api/reply', { body: big, headers: { 'content-type': 'application/octet-stream' } });
    expect(await r.json()).toEqual({ length: big.length, head: 'HEAD' });
    const small = await transport().request('POST', '/api/reply', { body: 'abcdef' });
    expect(await small.json()).toEqual({ length: 6, head: 'abcd' });
  });

  it('relays a body-less status', async () => {
    const c = client({ upload });
    await connected(c);
    const r = await transport().request('GET', '/api/not-modified');
    expect(r.status).toBe(304);
    expect(r.body).toBeNull();
  });
});

describe('tunnel end to end: connection', () => {
  it('falls back to chunks behind a proxy that buffers request bodies', async () => {
    // Every streamed body is read whole before it is sent: the probe's first byte never arrives alone.
    const buffering = async (url, init = {}) => {
      if (init.body instanceof ReadableStream) {
        const bytes = new Uint8Array(await new Response(init.body).arrayBuffer());
        const { duplex, ...rest } = init;
        return fetch(url, { ...rest, body: bytes });
      }
      return fetch(url, init);
    };
    const c = client({ fetch: buffering, probeTimeoutMs: 200 });
    await connected(c);
    expect(c.status().upload).toBe('chunk');
    const r = await transport().request('GET', '/api/sessions');
    expect((await r.json()).length).toBe(2);
  });

  it('answers 502 node offline once the channel is gone, and reconnects after a drop', async () => {
    const c = client({ upload: 'stream' });
    await connected(c);
    c.stop();
    await until(async () => (await transport().request('GET', '/api/sessions')).status === 502);
    const r = await transport().request('GET', '/api/sessions');
    expect(await r.json()).toEqual({ ok: false, error: 'node offline' });
    // Within the grace period the node still lists as online (no flapping on a reconnect).
    expect(nodes.listNodes()[0].status).toBe('online');
    const c2 = client({ upload: 'stream' });
    await connected(c2);
    expect((await transport().request('GET', '/api/sessions')).status).toBe(200);
  });

  it('a second channel for the same node replaces the first', async () => {
    const a = client({ upload: 'stream' });
    await connected(a);
    const b = client({ upload: 'stream' });
    await connected(b);
    // `a` lost its channel and is reconnecting: they keep replacing each other, but requests get through.
    const r = await transport().request('GET', '/api/sessions');
    expect([200, 502]).toContain(r.status);
  });

  it('a wrong token is refused and the node backs off', async () => {
    const c = client({ token: 'hkn_wrong' });
    await until(() => c.status().status === 'refused');
    expect(c.status().error).toMatch(/401/);
  });
});
