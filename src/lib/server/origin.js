// The origin a browser used to reach us, for links and commands we hand back (enrolment, pairing).
// X-Forwarded-Proto / X-Forwarded-Host first (a reverse proxy), then the scheme of the request's
// own Origin header when it names this host (a browser sends one on every POST), then the URL
// SvelteKit built. The last one alone is not enough: without ORIGIN, adapter-node assumes https.
export function publicOrigin(event) {
  const h = event.request.headers;
  const first = (v) => String(v || '').split(',')[0].trim();
  const host = first(h.get('x-forwarded-host')) || h.get('host') || event.url.host;
  let proto = first(h.get('x-forwarded-proto'));
  if (!proto) {
    try {
      const o = new URL(h.get('origin') || '');
      if (o.host === host) proto = o.protocol.replace(/:$/, '');
    } catch (_) { /* no usable Origin */ }
  }
  return `${proto || event.url.protocol.replace(/:$/, '')}://${host}`;
}
