// server/relayPolicy.js hardenRelayedHeaders, through server/remoteRoute.js relayResponse: another
// machine's answer can be read on this origin, never run, redirect or widen CORS.
import { describe, it, expect } from 'vitest';
import { relayResponse } from '../server/remoteRoute.js';

const relay = (headers, status = 200) => relayResponse(new Response('x', { status, headers }));

describe('relayed responses', () => {
  it('download anything that could run here, inline the rest, never sniffed', () => {
    for (const type of ['text/html; charset=utf-8', 'image/svg+xml', 'application/xml', 'text/javascript', 'application/octet-stream']) {
      const h = relay({ 'content-type': type }).headers;
      expect(h.get('content-disposition'), type).toMatch(/^attachment/);
      expect(h.get('x-content-type-options')).toBe('nosniff');
      expect(h.get('content-security-policy')).toMatch(/sandbox/);
    }
    for (const type of ['application/json', 'text/event-stream', 'image/png', 'video/mp4', 'audio/mpeg', 'text/plain; charset=utf-8', 'application/pdf']) {
      expect(relay({ 'content-type': type }).headers.get('content-disposition'), type).toBeNull();
    }
    expect(relay({ 'content-type': 'text/html', 'content-disposition': 'inline; filename="a.html"' }).headers.get('content-disposition')).toBe('attachment; filename="a.html"');
  });

  it('strip redirects, refreshes, CORS and the machine\'s own CSP', () => {
    const h = relay({ 'content-type': 'application/json', location: 'https://evil', refresh: '0;url=https://evil', 'access-control-allow-origin': '*', 'access-control-allow-credentials': 'true', 'content-security-policy': "script-src 'unsafe-inline'", 'set-cookie': 'a=b' }).headers;
    for (const k of ['location', 'refresh', 'access-control-allow-origin', 'access-control-allow-credentials', 'set-cookie']) expect(h.get(k), k).toBeNull();
    expect(h.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(h.get('content-type')).toBe('application/json');
  });
});
