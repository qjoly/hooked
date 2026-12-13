/*
 * /api/client-builds: GET → { targets, jobs, builds }, what the service can build, where each build
 * stands (with the end of its log) and the builds it holds. POST start { platform } → starts a build
 * from HEAD of the checkout (the running one is returned as it is). GET file?platform=&id= → the
 * asset of a build, found from its manifest and never from a path in the request.
 */
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { configureClientBuilds, clientBuildsState, startClientBuild, clientBuildFile } from './lib/builds.js';

export default (ctx) => {
  configureClientBuilds({ dir: ctx.dataDir, gitRoot: ctx.gitRoot });
  return {
    '': { GET: () => ctx.json(clientBuildsState(), { headers: { 'Cache-Control': 'no-cache' } }) },
    start: {
      async POST(request) {
        const body = await request.json().catch(() => ({}));
        try {
          return ctx.json(await startClientBuild(body && body.platform));
        } catch (e) {
          return ctx.json({ error: e.code || 'build_failed', message: e.message }, { status: e.code ? 400 : 500 });
        }
      },
    },
    file: {
      GET(request) {
        const q = new URL(request.url).searchParams;
        const file = clientBuildFile(q.get('platform') || '', q.get('id') || '');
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
      },
    },
  };
};
