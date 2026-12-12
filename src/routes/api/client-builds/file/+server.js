import fs from 'node:fs';
import { Readable } from 'node:stream';
import { clientBuildFile } from '#lib/server/core.js';

// A build the service holds, streamed from disk. The file is found from the platform and the build
// id of its manifest, never from a path in the request.
export function GET({ url }) {
  const file = clientBuildFile(url.searchParams.get('platform') || '', url.searchParams.get('id') || '');
  if (!file) return new Response('not found', { status: 404 });
  return new Response(Readable.toWeb(fs.createReadStream(file.path)), {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(file.size),
      'Content-Disposition': `attachment; filename="${file.name}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-cache',
    },
  });
}
