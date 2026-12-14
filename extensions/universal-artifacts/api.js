/*
 * /api/universal-artifacts: GET ?id= → { artifacts: [{ slug, type, name, at, url }] }, the
 * artifacts the session created through artifacts_create / artifacts_update (the universal
 * artifacts server), oldest first. Any transcript can carry them: no capability gate.
 *
 * `url` points at hooked's own content route below — not at the artifacts server: every route
 * there needs the account's token as `Authorization: Bearer`, which a native web view cannot send
 * (the desktop lens opens `url` in a WKWebView).
 *
 * /api/universal-artifacts/content: GET ?slug= → the artifact's raw bytes, fetched from the
 * artifacts server (settings `universalArtifacts.url` and `universalArtifacts.token`) and served
 * with its content type, so the web view needs no token. Markdown is rendered to a minimal HTML
 * page.
 */
import { transcriptUniversalArtifacts } from './server/transcript.js';
import { fetchArtifactRaw } from './lib/client.js';
import { renderMarkdown } from './server/index.js';

// The slugs the artifacts server generates: checked before the slug goes into its URL.
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// Agents write the artifacts, and they are served from hooked's origin: without a sandbox, an
// artifact's script could call hooked's API as the user. The sandbox gives the page an opaque
// origin; its scripts still run.
const SANDBOX = 'sandbox allow-scripts allow-popups allow-forms';

// The artifacts server stores text as UTF-8 but names no charset (`text/html`): a web view would
// guess another one for a page without <meta charset>.
function withCharset(contentType) {
  return contentType.startsWith('text/') && !/charset=/i.test(contentType) ? `${contentType}; charset=utf-8` : contentType;
}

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
    async GET(request) {
      const slug = new URL(request.url).searchParams.get('slug');
      if (!slug) return ctx.fail(400, 'slug required');
      if (!SLUG_RE.test(slug)) return ctx.fail(404, 'artifact not found');
      const settings = ctx.settings();
      const token = settings['universalArtifacts.token'];
      if (!token) return ctx.fail(503, 'no artifacts token: set it in Settings → Extensions → Universal Artifacts');
      const raw = await fetchArtifactRaw(settings['universalArtifacts.url'], token, slug);
      if (!raw.ok) return ctx.fail(raw.status === 404 ? 404 : 502, raw.error);
      const headers = { 'cache-control': 'no-store', 'content-security-policy': SANDBOX };
      if (raw.contentType.startsWith('text/markdown')) {
        const title = slug.replace(/&/g, '&amp;').replace(/</g, '&lt;');
        return new Response(markdownPage(title, renderMarkdown(raw.content.toString('utf8'))), {
          headers: { ...headers, 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return new Response(raw.content, { headers: { ...headers, 'content-type': withCharset(raw.contentType) } });
    },
  },
});
