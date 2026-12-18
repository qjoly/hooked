/*
 * /api/universal-artifacts: GET ?id= → { artifacts: [{ slug, type, name, at, url }] }, the
 * artifacts the session named through artifacts_create, artifacts_update, artifacts_open or
 * artifacts_get (the universal artifacts server), oldest first. Any transcript can carry them: no
 * capability gate. The ones the transcript cannot name (only opened, or updated without the
 * create) take their name and type from the artifacts server.
 *
 * `url` points at hooked's own content route below — not at the artifacts server: every route
 * there needs the account's token as `Authorization: Bearer`, which a native web view cannot send
 * (the desktop lens opens `url` in a WKWebView).
 *
 * /api/universal-artifacts/view: GET ?slug= → the page `url` opens: hooked's editor shell around
 * the artifact (server/editor.js), which shows it in a sandboxed frame and lets a person change
 * its words and move its blocks.
 *
 * /api/universal-artifacts/content: GET ?slug= → the artifact's raw bytes, fetched from the
 * artifacts server (settings `universalArtifacts.url` and `universalArtifacts.token`) and served
 * with its content type, so the web view needs no token. Markdown is rendered to a minimal HTML
 * page. With `&embed=1` (the shell's frame), an HTML or Markdown page also gets the editor's
 * scripts and the version it shows.
 *
 * /api/universal-artifacts/edit: POST { slug, baseVersion, edits } → { ok, version }: changes the
 * words of the artifact as it was at `baseVersion`. With `move: { element, before | after }` in place
 * of `edits`, moves a block of an HTML page, named by the ids of the embedded page.
 * /api/universal-artifacts/restore: POST { slug, version, baseVersion } → { ok, version }: restores
 * a saved version (the shell's undo).
 * Both refuse with 409 and the current `version` when the artifact changed since.
 *
 * /api/universal-artifacts/convert: POST { slug, baseVersion, block, type } → { ok, version }: changes
 * the type of a Markdown artifact's block (paragraph, title, list…). Refuses with 409 as above.
 *
 * /api/universal-artifacts/history: GET ?slug= → { ok, version, history }: every version of the
 * artifact, newest first, with who wrote it and the words it changed (the shell's History column).
 */
import { randomBytes } from 'node:crypto';
import { transcriptUniversalArtifacts } from './server/transcript.js';
import {
  fetchArtifactRaw, fetchArtifactList, fetchArtifact, fetchArtifactHistory,
  editArtifactText, moveArtifactElement, replaceArtifactContent, convertArtifactBlock, restoreArtifactVersion,
} from './lib/client.js';
import { renderMarkdown } from './server/index.js';
import { editorShellCsp, editorShellPage, editorFrameScript, withEditorFrameScript } from './server/editor.js';
import { applyMarkdownTextEdits, MarkdownEditError } from './lib/markdown-edits.js';
import { renderBlocks } from './lib/markdown-blocks.js';

// The slugs the artifacts server generates: checked before the slug goes into its URL.
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// Agents write the artifacts, and they are served from hooked's origin: without a sandbox, an
// artifact's script could call hooked's API as the user. The sandbox gives the page an opaque
// origin; its scripts still run.
const SANDBOX = 'sandbox allow-scripts allow-popups allow-forms';

const NO_TOKEN = 'no artifacts token: set it in Settings → Extensions → Universal Artifacts';

// The artifacts server stores text as UTF-8 but names no charset (`text/html`): a web view would
// guess another one for a page without <meta charset>.
function withCharset(contentType) {
  return contentType.startsWith('text/') && !/charset=/i.test(contentType) ? `${contentType}; charset=utf-8` : contentType;
}

function markdownPage(title, body, script = '') {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 46rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.6; }
  pre { background: #f4f4f5; padding: 0.75rem 1rem; border-radius: 6px; overflow-x: auto; }
  code, pre[data-block] { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; }
  blockquote { border-left: 3px solid #d4d4d8; margin-left: 0; padding-left: 1rem; color: #52525b; }
  img, svg { max-width: 100%; }
  li.task { list-style: none; }
  li.task > input { margin: 0 0.4em 0 -1.4em; }
</style>
</head>
<body>
${body}
${script}</body>
</html>`;
}

export default (ctx) => {
  // slug → { name, type }, as the artifacts server described it. Kept: the server cannot rename an
  // artifact nor change its type, and asking again on every poll of the list would spend the
  // account's rate limit, which the content route shares.
  const described = new Map();

  async function withServerNames(artifacts) {
    const unnamed = (a) => a.type === 'unknown' && !described.has(a.slug);
    if (artifacts.some(unnamed)) {
      const settings = ctx.settings();
      const token = settings['universalArtifacts.token'];
      // Without a token, or while the server cannot answer, the slug stays the name.
      const list = token ? await fetchArtifactList(settings['universalArtifacts.url'], token) : { ok: false };
      for (const a of list.ok ? list.artifacts : []) {
        if (a?.slug && a.name && a.type) described.set(String(a.slug), { name: String(a.name).slice(0, 200), type: String(a.type) });
      }
    }
    return artifacts.map((a) => (a.type === 'unknown' && described.has(a.slug) ? { ...a, ...described.get(a.slug) } : a));
  }

  // The artifacts server's answer to a refused request, passed on with what explains it.
  function serverFailure({ status, error, details }) {
    if (status === 409) return ctx.fail(409, error, { version: details?.version });
    if (status === 422) return ctx.fail(422, error, { edit: details?.edit, matches: details?.matches });
    if (status === 400 || status === 404) return ctx.fail(status, error);
    return ctx.fail(502, error);
  }

  // The artifact a GET route names, with the server to ask it from, or the answer refusing it.
  function readRequest(params) {
    const slug = params.get('slug');
    if (!slug) return { refused: ctx.fail(400, 'slug required') };
    if (!SLUG_RE.test(slug)) return { refused: ctx.fail(404, 'artifact not found') };
    const settings = ctx.settings();
    const token = settings['universalArtifacts.token'];
    if (!token) return { refused: ctx.fail(503, NO_TOKEN) };
    return { slug, serverUrl: settings['universalArtifacts.url'], token };
  }

  // The body of an edit route, with the server to send it to, or the answer refusing it.
  async function editRequest(request, requiredIntegers) {
    const body = await ctx.readJson(request);
    if (!body || typeof body !== 'object' || typeof body.slug !== 'string') return { refused: ctx.fail(400, 'slug required') };
    if (!SLUG_RE.test(body.slug)) return { refused: ctx.fail(404, 'artifact not found') };
    const missing = requiredIntegers.filter((key) => !Number.isInteger(body[key]));
    if (missing.length) return { refused: ctx.fail(400, `${missing.join(' and ')} must be integers`) };
    const settings = ctx.settings();
    const token = settings['universalArtifacts.token'];
    if (!token) return { refused: ctx.fail(503, NO_TOKEN) };
    return { body, serverUrl: settings['universalArtifacts.url'], token };
  }

  return {
    '': {
      async GET(request) {
        const id = new URL(request.url).searchParams.get('id');
        if (!id) return ctx.fail(400, 'id required');
        const s = ctx.findSessionAny(id);
        if (!s || !s.file) return ctx.fail(404, 'session not found');
        const artifacts = transcriptUniversalArtifacts(s.file, { hookedPort: ctx.port });
        return ctx.json({ artifacts: await withServerNames(artifacts) });
      },
    },
    view: {
      GET(request) {
        const slug = new URL(request.url).searchParams.get('slug');
        if (!slug) return ctx.fail(400, 'slug required');
        if (!SLUG_RE.test(slug)) return ctx.fail(404, 'artifact not found');
        const nonce = randomBytes(16).toString('base64');
        return new Response(editorShellPage(slug, nonce), {
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': editorShellCsp(nonce) },
        });
      },
    },
    content: {
      async GET(request) {
        const params = new URL(request.url).searchParams;
        const { refused, slug, serverUrl, token } = readRequest(params);
        if (refused) return refused;
        const headers = { 'cache-control': 'no-store', 'content-security-policy': SANDBOX };
        const htmlPage = (page) => new Response(page, { headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } });
        const title = slug.replace(/&/g, '&amp;').replace(/</g, '&lt;');

        // The JSON route, not the raw one: the editor needs the version of the content it edits.
        if (params.get('embed') === '1') {
          const current = await fetchArtifact(serverUrl, token, slug, { elementIds: true });
          if (!current.ok) return serverFailure(current);
          const { type, version, content, blocks, blockTypes } = current.artifact;
          if (type === 'html') return htmlPage(withEditorFrameScript(content, { version, scope: 'document' }));
          if (type === 'markdown') {
            const body = blocks ? renderBlocks(blocks) : renderMarkdown(content);
            return htmlPage(markdownPage(title, body, editorFrameScript({ version, scope: 'body', blockTypes })));
          }
          // SVG and images are shown as they are: nothing in them to type into.
        }

        const raw = await fetchArtifactRaw(serverUrl, token, slug);
        if (!raw.ok) return ctx.fail(raw.status === 404 ? 404 : 502, raw.error);
        if (raw.contentType.startsWith('text/markdown')) return htmlPage(markdownPage(title, renderMarkdown(raw.content.toString('utf8'))));
        return new Response(raw.content, { headers: { ...headers, 'content-type': withCharset(raw.contentType) } });
      },
    },
    history: {
      async GET(request) {
        const { refused, slug, serverUrl, token } = readRequest(new URL(request.url).searchParams);
        if (refused) return refused;
        const answer = await fetchArtifactHistory(serverUrl, token, slug);
        return answer.ok ? ctx.ok({ version: answer.version, history: answer.history }) : serverFailure(answer);
      },
    },
    edit: {
      async POST(request) {
        const { refused, body, serverUrl, token } = await editRequest(request, ['baseVersion']);
        if (refused) return refused;
        const { slug, baseVersion, edits, move } = body;
        if (move !== undefined) {
          const saved = await moveArtifactElement(serverUrl, token, slug, { baseVersion, move });
          return saved.ok ? ctx.ok({ version: saved.version }) : serverFailure(saved);
        }
        const current = await fetchArtifact(serverUrl, token, slug);
        if (!current.ok) return serverFailure(current);
        const { type, version, content, blocks } = current.artifact;
        if (version !== baseVersion) {
          return ctx.fail(409, `the artifact changed since: its current version is ${version}`, { version });
        }
        if (type !== 'markdown') {
          const saved = await editArtifactText(serverUrl, token, slug, { baseVersion, edits });
          return saved.ok ? ctx.ok({ version: saved.version }) : serverFailure(saved);
        }
        // The server takes Markdown whole: its text is mapped back to the source here, on the
        // page hooked rendered.
        let edited;
        try {
          edited = applyMarkdownTextEdits(content, edits, blocks);
        } catch (err) {
          if (err instanceof MarkdownEditError) return ctx.fail(422, err.message, { edit: err.edit, matches: err.matches });
          return ctx.fail(400, err.message);
        }
        const saved = await replaceArtifactContent(serverUrl, token, slug, { baseVersion, content: edited });
        if (!saved.ok) return serverFailure(saved);
        // Typed words can be Markdown ("# " starts a title) and an emptied block is gone: the page's
        // block ids would then name other blocks.
        const after = blocks && (await fetchArtifact(serverUrl, token, slug));
        const typesOf = (list) => list?.map((block) => block.type).join();
        const stale = Boolean(blocks) && typesOf(after.artifact?.blocks) !== typesOf(blocks);
        return ctx.ok({ version: saved.version, ...(stale ? { stale } : {}) });
      },
    },
    convert: {
      async POST(request) {
        const { refused, body, serverUrl, token } = await editRequest(request, ['baseVersion', 'block']);
        if (refused) return refused;
        const saved = await convertArtifactBlock(serverUrl, token, body.slug, { baseVersion: body.baseVersion, id: body.block, type: body.type });
        return saved.ok ? ctx.ok({ version: saved.version }) : serverFailure(saved);
      },
    },
    restore: {
      async POST(request) {
        const { refused, body, serverUrl, token } = await editRequest(request, ['version', 'baseVersion']);
        if (refused) return refused;
        const saved = await restoreArtifactVersion(serverUrl, token, body.slug, { version: body.version, baseVersion: body.baseVersion });
        return saved.ok ? ctx.ok({ version: saved.version }) : serverFailure(saved);
      },
    },
  };
};
