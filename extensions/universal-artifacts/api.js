/*
 * /api/universal-artifacts: GET ?id= → { artifacts: [{ slug, type, name, at, url }] }, the
 * artifacts the session created through artifacts_create / artifacts_update (the universal
 * artifacts server), oldest first. Any transcript can carry them: no capability gate.
 *
 * `url` points at hooked's own content route below — not at the artifacts server: that server
 * is API-only and guards every route with X-Artifacts-Token, which a native web view cannot
 * send (the desktop lens opens `url` in a WKWebView).
 *
 * /api/universal-artifacts/content: GET ?slug= → the artifact's raw bytes, served from the local
 * store (~/.artifacts) with the right content type, so the web view needs no token. Markdown is
 * rendered to a minimal HTML page.
 */
import { transcriptUniversalArtifacts } from './server/transcript.js';
import { artifactsHome, readArtifactRaw, contentTypeFor } from './server/store.js';
import { renderMarkdown } from './server/index.js';

function markdownPage(title, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 46rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.6; }
  pre { background: #f4f4f5; padding: 0.75rem 1rem; border-radius: 6px; overflow-x: auto; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; }
  blockquote { border-left: 3px solid #d4d4d8; margin-left: 0; padding-left: 1rem; color: #52525b; }
  img, svg { max-width: 100%; }
</style>
</head>
<body>
${body}
</body>
</html>`;
}

export default (ctx) => ({
  '': {
    GET(request) {
      const id = new URL(request.url).searchParams.get('id');
      if (!id) return ctx.fail(400, 'id required');
      const s = ctx.findSessionAny(id);
      if (!s || !s.file) return ctx.fail(404, 'session not found');
      return ctx.json({ artifacts: transcriptUniversalArtifacts(s.file, { hookedPort: ctx.port }) });
    },
  },
  content: {
    GET(request) {
      const slug = new URL(request.url).searchParams.get('slug');
      if (!slug) return ctx.fail(400, 'slug required');
      const raw = readArtifactRaw(artifactsHome(ctx), slug);
      if (!raw) return ctx.fail(404, 'artifact not found');
      const headers = { 'content-type': contentTypeFor(raw.type, raw.ext), 'cache-control': 'no-store' };
      if (raw.type === 'markdown') {
        const title = slug.replace(/&/g, '&amp;').replace(/</g, '&lt;');
        return new Response(markdownPage(title, renderMarkdown(raw.content.toString('utf8'))), {
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
        });
      }
      return new Response(raw.content, { headers });
    },
  },
});
