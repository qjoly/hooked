import { readUpload } from '#lib/server/core.js';

// Serve a file attached from the composer. `readUpload` restricts to hooked's uploads dir; HTML/SVG
// and unknown types are downloads, never rendered inline. Names are unique + immutable.
export function GET({ url }) {
  const f = readUpload(url.searchParams.get('path') || '');
  if (!f) return new Response('not found', { status: 404 });
  const ascii = f.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const utf8 = encodeURIComponent(f.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return new Response(f.buffer, {
    headers: {
      'Content-Type': f.contentType,
      'Content-Disposition': `${f.inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${utf8}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=31536000, immutable',
    },
  });
}
