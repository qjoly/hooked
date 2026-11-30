import fs from 'node:fs';
import { Readable } from 'node:stream';
import { desktopFile } from '#lib/server/core.js';

// The desktop binary (`part=binary`, the default) or its checksum file (`part=sha256`), streamed
// from disk. Only what `desktopLatest` offers is served: a fixed file name per known platform, never
// a path from the request.
export function GET({ url }) {
  const file = desktopFile(url.searchParams.get('platform') || '', url.searchParams.get('part') || 'binary');
  if (!file) return new Response('not found', { status: 404 });
  const sha = file.name.endsWith('.sha256');
  return new Response(Readable.toWeb(fs.createReadStream(file.path)), {
    headers: {
      'Content-Type': sha ? 'text/plain; charset=utf-8' : 'application/octet-stream',
      'Content-Length': String(file.size),
      'Content-Disposition': `attachment; filename="${file.name}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-cache',
    },
  });
}
