/*
 * The hub's pending-request machinery (tunnelHub.js), driven by hand: a channel opened with a
 * Request, the `req` events read off it, responses posted as Requests.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createTunnelHub, relayHeaders } from '../server/tunnelHub.js';
const { installHubContext } = await import('./context.mjs');
const CTX = await installHubContext();

const NODES = { 'tok-a': { id: 'a' }, 'tok-b': { id: 'b' } };
const verify = (request) => NODES[(request.headers.get('authorization') || '').replace(/^Bearer /, '')] || null;
const hdr = (tok, id, extra = {}) => ({ authorization: `Bearer ${tok}`, 'x-hooked-node': id, ...extra });
const hubs = [];

function makeHub(opts = {}) {
  const events = { connect: [], disconnect: [] };
  const hub = createTunnelHub({
    verify,
    onConnect: (id, info) => events.connect.push([id, info]),
    onDisconnect: (id) => events.disconnect.push(id),
    ...opts,
  });
  hubs.push(hub);
  return { hub, events };
}

// Opens node `id`'s channel; next() resolves to the next { event, data }.
async function open(hub, tok = 'tok-a', id = 'a') {
  const res = await hub.handleTunnel(new Request('http://hub/api/hub/tunnel', { headers: hdr(tok, id) }));
  expect(res.status).toBe(200);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const queue = [];
  async function next() {
    for (;;) {
      const i = buf.indexOf('\n\n');
      if (i >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = /event: (\w+)/.exec(block);
        const data = /data: (.*)/.exec(block);
        if (ev && data) return { event: ev[1], data: JSON.parse(data[1]) };
        continue;
      }
      const { done, value } = await reader.read();
      if (done) return null;
      buf += dec.decode(value);
    }
  }
  return { next, close: () => reader.cancel(), queue };
}

const respond = (hub, reqId, { status = 200, headers = [['content-type', 'text/plain']], body = 'ok', tok = 'tok-a', id = 'a' } = {}) =>
  hub.handleResponse(new Request(`http://hub/api/hub/tunnel/${reqId}`, {
    method: 'POST',
    headers: hdr(tok, id, { 'x-hooked-status': String(status), 'x-hooked-headers': JSON.stringify(headers) }),
    body,
  }), reqId);

afterEach(() => { for (const h of hubs.splice(0)) h.close(); });

describe('tunnel hub: channels', () => {
  it('refuses a missing or foreign token, and a node id that is not the token\'s', async () => {
    const { hub } = makeHub();
    expect((await hub.handleTunnel(new Request('http://hub/api/hub/tunnel'))).status).toBe(401);
    expect((await hub.handleTunnel(new Request('http://hub/api/hub/tunnel', { headers: hdr('tok-x', 'a') }))).status).toBe(401);
    expect((await hub.handleTunnel(new Request('http://hub/api/hub/tunnel', { headers: hdr('tok-a', 'b') }))).status).toBe(403);
  });

  it('marks a node speaking another protocol incompatible', async () => {
    const { hub, events } = makeHub();
    const r = await hub.handleTunnel(new Request('http://hub/api/hub/tunnel', { headers: hdr('tok-a', 'a', { 'x-hooked-tunnel': '2', 'x-hooked-version': '3.0.0' }) }));
    expect(r.status).toBe(409);
    expect(events.connect).toEqual([['a', { version: '3.0.0', compatible: false }]]);
  });

  it('says hello, and a new channel replaces the old one without a disconnect', async () => {
    const { hub, events } = makeHub();
    const c1 = await open(hub);
    expect((await c1.next()).event).toBe('hello');
    const c2 = await open(hub);
    expect((await c2.next()).event).toBe('hello');
    expect(await c1.next()).toBeNull(); // closed by the hub
    expect(events.disconnect).toEqual([]);
    await c2.close();
    expect(events.disconnect).toEqual(['a']);
    expect(hub.hasChannel('a')).toBe(false);
  });

  it('pings', async () => {
    const { hub } = makeHub({ pingMs: 20 });
    const c = await open(hub);
    await c.next();
    expect((await c.next()).event).toBe('ping');
  });
});

describe('tunnel hub: pending requests', () => {
  it('pushes the request, resolves with the posted response, keeps the POST open while the body flows', async () => {
    const { hub } = makeHub();
    const c = await open(hub);
    await c.next();
    const p = hub.request('a', 'get', '/api/sessions', { headers: { accept: 'application/json' } });
    const { event, data } = await c.next();
    expect(event).toBe('req');
    expect(data).toMatchObject({ method: 'GET', path: '/api/sessions', headers: { accept: 'application/json' } });
    expect(data.reqId).toMatch(/^[0-9a-f]{32}$/);
    const post = respond(hub, data.reqId, { status: 201, headers: [['content-type', 'application/json'], ['set-cookie', 'a=1'], ['content-length', '9']], body: '{"a":1}' });
    const r = await p;
    expect(r.status).toBe(201);
    expect(r.headers.get('set-cookie')).toBeNull();
    expect(await r.json()).toEqual({ a: 1 });
    expect((await post).status).toBe(200);
    expect(hub.pendingCount()).toBe(0);
  });

  it('a response for another node\'s request, or an unknown one, is refused', async () => {
    const { hub } = makeHub();
    const c = await open(hub);
    await c.next();
    const p = hub.request('a', 'GET', '/api/x');
    const { data } = await c.next();
    expect((await respond(hub, data.reqId, { tok: 'tok-b', id: 'b' })).status).toBe(404);
    expect((await respond(hub, 'f'.repeat(32))).status).toBe(404);
    const post = respond(hub, data.reqId);
    expect(await (await p).text()).toBe('ok'); // the POST lasts until the body is read
    expect((await post).status).toBe(200);
    expect((await respond(hub, data.reqId)).status).toBe(404); // answered already
  });

  it('times out to 504 and tells the node to cancel', async () => {
    const { hub } = makeHub({ firstByteMs: 30 });
    const c = await open(hub);
    await c.next();
    const p = hub.request('a', 'GET', '/api/slow');
    const { data } = await c.next();
    const r = await p;
    expect(r.status).toBe(504);
    expect(await c.next()).toEqual({ event: 'cancel', data: { reqId: data.reqId } });
    expect(hub.pendingCount()).toBe(0);
  });

  it('an abort before the response rejects with AbortError and cancels on the node', async () => {
    const { hub } = makeHub();
    const c = await open(hub);
    await c.next();
    const ac = new AbortController();
    const p = hub.request('a', 'GET', '/api/slow', { signal: ac.signal });
    const { data } = await c.next();
    ac.abort();
    await expect(p).rejects.toThrow(/abort/i);
    expect(await c.next()).toEqual({ event: 'cancel', data: { reqId: data.reqId } });
    expect(hub.pendingCount()).toBe(0);
    const pre = new AbortController();
    pre.abort();
    await expect(hub.request('a', 'GET', '/x', { signal: pre.signal })).rejects.toThrow();
  });

  it('a dropped channel answers its pending requests 502 node offline', async () => {
    const { hub } = makeHub();
    const c = await open(hub);
    await c.next();
    const p = hub.request('a', 'GET', '/api/slow');
    await c.next();
    await c.close();
    const r = await p;
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ ok: false, error: 'node offline' });
    expect((await hub.request('a', 'GET', '/x')).status).toBe(502);
  });

  it('inlines a small body in base64, hands a big one out once from /body', async () => {
    const { hub } = makeHub({ inlineBodyMax: 8 });
    const c = await open(hub);
    await c.next();
    hub.request('a', 'POST', '/api/x', { body: 'tiny' });
    expect(Buffer.from((await c.next()).data.body, 'base64').toString()).toBe('tiny');
    hub.request('a', 'POST', '/api/x', { body: 'a bigger body' });
    const { data } = await c.next();
    expect(data.body).toBeUndefined();
    expect(data.bodySize).toBe(13);
    const get = () => hub.handleBody(new Request(`http://hub/api/hub/tunnel/${data.reqId}/body`, { headers: hdr('tok-a', 'a') }), data.reqId);
    expect(await (await get()).text()).toBe('a bigger body');
    expect((await get()).status).toBe(404);
  });

  it('assembles a chunked response in order', async () => {
    const { hub } = makeHub();
    const c = await open(hub);
    await c.next();
    const p = hub.request('a', 'GET', '/api/x');
    const { data } = await c.next();
    const chunk = (seq, body, end, extra = {}) => hub.handleChunk(new Request(`http://hub/api/hub/tunnel/${data.reqId}/chunk`, {
      method: 'POST', headers: hdr('tok-a', 'a', extra), body,
    }), data.reqId, new URLSearchParams(`seq=${seq}${end ? '&end=1' : ''}`));
    expect((await chunk(0, 'hel', false, { 'x-hooked-status': '200', 'x-hooked-headers': '{"content-type":"text/plain"}' })).status).toBe(200);
    const r = await p;
    expect(r.headers.get('content-type')).toBe('text/plain');
    expect((await chunk(2, 'x', false)).status).toBe(409);
    await chunk(1, 'lo', false);
    await chunk(2, '', true);
    expect(await r.text()).toBe('hello');
  });

  it('close() answers everything 502 and refuses new channels', async () => {
    const { hub } = makeHub();
    const c = await open(hub);
    await c.next();
    const p = hub.request('a', 'GET', '/api/slow');
    hub.close('hub stopped');
    expect((await p).status).toBe(502);
    expect((await hub.handleTunnel(new Request('http://hub/api/hub/tunnel', { headers: hdr('tok-a', 'a') }))).status).toBe(503);
  });
});

describe('relayHeaders', () => {
  it('drops hop-by-hop, encoding and cookies, keeps the rest', () => {
    const h = relayHeaders(JSON.stringify([['Content-Type', 'text/event-stream'], ['Transfer-Encoding', 'chunked'], ['Content-Encoding', 'gzip'], ['ETag', '"x"'], ['Set-Cookie', 'a']]));
    expect([...h]).toEqual([['content-type', 'text/event-stream'], ['etag', '"x"']]);
    expect([...relayHeaders('not json')]).toEqual([]);
  });
});
