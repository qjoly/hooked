/*
 * V2 agent tools across machines, node side: /api/node/upstream forwards the machine tools' calls to
 * the hub with the node's token, which never reaches the caller.
 */
import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import { upstreamRequest, upstreamPathOk } from '../server/upstream.js';
const { installNodeContext } = await import('./context.mjs');
const CTX = await installNodeContext();

// Generated per run: no literal in the repo looks like a secret.
const TOKEN = 'hkn_' + randomBytes(9).toString('base64url');
const CONFIG = () => ({ hubUrl: 'https://hub.example', token: TOKEN, nodeId: 'laptop' });

const event = ({ method = 'GET', path = 'nodes', search = '', principal = null, headers = {}, body } = {}) => {
  const url = new URL(`http://localhost/api/node/upstream/${path}${search}`);
  return { url, params: { path }, locals: { principal }, request: new Request(url, { method, headers, body }) };
};

function fakeFetch(status = 200, payload = { nodes: [] }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', 'set-cookie': 'hub=1' } });
  };
  return { calls, fetchImpl };
}

describe('/api/node/upstream', () => {
  it('forwards to the hub with the node token, server-side only', async () => {
    const f = fakeFetch(200, { nodes: [{ id: 'box' }] });
    const res = await upstreamRequest(event({ headers: { authorization: 'Bearer hki_internal', 'x-hooked-caller-key': 'lk' } }), {
      config: CONFIG, fetchImpl: f.fetchImpl, sessionIdForKey: (k) => (k === 'lk' ? 'sess-1' : null),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(TOKEN);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect([...res.headers.values()].join(' ')).not.toContain(TOKEN);
    expect(f.calls[0].url).toBe('https://hub.example/api/hub/nodes');
    const h = f.calls[0].init.headers;
    expect(h.authorization).toBe(`Bearer ${TOKEN}`);
    expect(h['x-hooked-node']).toBe('laptop');
    expect(h['x-hooked-caller']).toBe('sess-1');
    expect(h['x-hooked-caller-key']).toBeUndefined();
  });

  it('forwards a write to another machine through the hub cross route, body and query included', async () => {
    const f = fakeFetch(200, { ok: true });
    const res = await upstreamRequest(event({ method: 'POST', path: 'cross/box/api/reply', search: '?x=1', headers: { 'content-type': 'application/json' }, body: '{"id":"s","text":"t"}' }), { config: CONFIG, fetchImpl: f.fetchImpl });
    expect(res.status).toBe(200);
    expect(f.calls[0].url).toBe('https://hub.example/api/hub/cross/box/api/reply?x=1');
    expect(f.calls[0].init.method).toBe('POST');
    expect(Buffer.from(f.calls[0].init.body).toString()).toBe('{"id":"s","text":"t"}');
  });

  it('relays the hub\'s refusal (no grant) as is', async () => {
    const f = fakeFetch(403, { ok: false, error: 'this machine may not reach the other machines' });
    const res = await upstreamRequest(event({ path: 'cross/box/api/sessions' }), { config: CONFIG, fetchImpl: f.fetchImpl });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/may not reach/);
  });

  it('forwards nothing but nodes and cross/<machine>/api/…', async () => {
    const f = fakeFetch();
    for (const p of ['enroll-codes', 'tunnel', 'journal', 'nodes/cross-node', 'cross/box/other', 'cross/../api/x', 'cross/BOX/api/x', 'cross//api']) {
      expect((await upstreamRequest(event({ path: p }), { config: CONFIG, fetchImpl: f.fetchImpl })).status).toBe(404);
    }
    expect((await upstreamRequest(event({ method: 'DELETE', path: 'nodes' }), { config: CONFIG, fetchImpl: f.fetchImpl })).status).toBe(404);
    expect(f.calls.length).toBe(0);
    expect(upstreamPathOk('cross/box/api')).toBe(true);
    expect(upstreamPathOk('cross/box/api/session')).toBe(true);
  });

  it('503 without a hub, 502 when the hub is unreachable, 403 for a node principal', async () => {
    expect((await upstreamRequest(event(), { config: () => null })).status).toBe(503);
    const down = await upstreamRequest(event(), { config: CONFIG, fetchImpl: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } });
    expect(down.status).toBe(502);
    expect(await down.text()).not.toContain(TOKEN);
    expect((await upstreamRequest(event({ principal: { kind: 'node', id: 'x', scopes: ['node'] } }), { config: CONFIG })).status).toBe(403);
  });
});

describe('/api/node/upstream refuses what came from the hub', () => {
  it("never lets a hub request bounce back out under this node's name", async () => {
    const f = fakeFetch();
    for (const ev of [
      event({ principal: { kind: 'hub', id: 'https://hub.example', scopes: ['read', 'drive'] } }),
      event({ principal: { kind: 'node', id: 'x', scopes: ['node'] } }),
      event({ headers: { 'x-hooked-via': 'hub' } }),
    ]) {
      expect((await upstreamRequest(ev, { config: CONFIG, fetchImpl: f.fetchImpl })).status).toBe(403);
    }
    expect(f.calls).toHaveLength(0);
  });
});
