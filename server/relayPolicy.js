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

// What another machine's answer may do once relayed to a browser on this origin: nothing but be
// read. It must never run script here (an HTML or SVG page, a sniffed type), redirect, refresh, or
// widen CORS: a compromised machine (a Che workspace on an untrusted repo) answering a file or image
// link the owner clicks would otherwise act with the owner's session. Shown inline: JSON, event
// streams, plain text, raster images, audio, video and PDF; anything else downloads.
const INLINE_TYPES = /^(application\/json|text\/event-stream|text\/plain|text\/markdown|text\/csv|image\/(png|jpeg|gif|webp|avif)|audio\/[\w.+-]+|video\/[\w.+-]+|application\/pdf)\s*(;|$)/i;
const STRIPPED_RESPONSE_HEADERS = ['location', 'refresh', 'link', 'content-security-policy', 'content-security-policy-report-only', 'x-frame-options'];

export function hardenRelayedHeaders(headers) {
  for (const k of [...headers.keys()]) {
    if (STRIPPED_RESPONSE_HEADERS.includes(k) || k.startsWith('access-control-')) headers.delete(k);
  }
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
  headers.set('X-Frame-Options', 'DENY');
  const type = headers.get('content-type') || '';
  if (!INLINE_TYPES.test(type)) {
    const name = /filename\*?=([^;]+)/i.exec(headers.get('content-disposition') || '')?.[1];
    headers.set('Content-Disposition', name ? `attachment; filename=${name.trim()}` : 'attachment');
  }
  return headers;
}
