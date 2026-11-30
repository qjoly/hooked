/*
 * What crosses a machine boundary in the multi-machine feature, in one place: the hub relaying a
 * browser's request to a node (server/remoteRoute.js, the hub's transports and proxies) and a node
 * relaying the hub's request to its own server (extensions/node/server/filter.js). Every relay imports
 * these, so tightening one rule tightens it everywhere. Pure, no import.
 */

// Request headers never passed on: hop-by-hop, the caller's credentials (each side authenticates
// with its own token), and what describes the caller's connection.
export const DROP_REQUEST_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'host', 'content-length', 'accept-encoding', 'authorization', 'cookie',
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'x-real-ip', 'origin', 'referer',
]);

// Response headers never relayed: hop-by-hop, the framing and encoding of the other connection (its
// fetch already undid the encoding), and the other side's cookies (meaningless on this origin).
export const DROP_RESPONSE_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'trailers',
  'transfer-encoding', 'upgrade', 'content-encoding', 'content-length', 'set-cookie',
]);

// API paths of another machine never reachable through a hub (relative to /api/): its credentials,
// and its own link to the fleet (hub registry, node upstream).
export const MACHINE_PRIVATE_PATH = /^(auth|hub|node)(\/|$)/;
