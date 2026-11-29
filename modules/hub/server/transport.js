/*
 * Transports: how the hub sends an HTTP request to a node's own API. Same shape whatever the way
 * the node is reached, so the aggregation and the proxy never know which one they hold:
 *
 *   { mode, request(method, path, { headers, body, signal }) → Promise<Response>, status() }
 *
 * The Response is a WHATWG Response whose body streams (an SSE stream works through it).
 *
 *   - tunnel: the node keeps an outbound channel open to the hub (tunnelHub.js).
 *   - direct: the hub calls the node's URL with the node's token. V2: a stub answering 501.
 */

const notImplemented = () => new Response(JSON.stringify({ ok: false, error: 'direct mode is not implemented yet (V2): use mode "tunnel"' }), {
  status: 501, headers: { 'Content-Type': 'application/json' },
});

export function tunnelTransport(hub, id, status) {
  return {
    mode: 'tunnel',
    request: (method, path, opts = {}) => hub.request(id, method, path, opts),
    status,
  };
}

// V2: entry.url + entry.token, plain fetch to `${url}${path}` with `Authorization: Bearer <token>`.
export function directTransport(_entry, status) {
  return {
    mode: 'direct',
    request: async () => notImplemented(),
    status,
  };
}
