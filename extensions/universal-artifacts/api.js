/**
 * API endpoints for the Universal Artifacts extension.
 * Provides endpoints to fetch artifact content and metadata.
 */

import { fetchArtifactRaw, fetchArtifactMetadata, checkServerHealth, getArtifactUrl } from './lib/client.js';
import { renderArtifact } from './server/index.js';

/**
 * Generate HTML for rendering an artifact inline.
 */
function artifactToHtml(artifactInfo, content, contentType) {
  const { slug, type, name } = artifactInfo;
  const renderType = type || (contentType ? contentType.split('/')[0] : null);
  
  if (!content) {
    return `<div class="artifact-placeholder" data-slug="${slug}">
  <span>Artifact "${name || slug}" is unavailable</span>
</div>`;
  }

  const escapedSlug = slug.replace(/[&"<>'`]/g, (c) => {
    const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;', '`': '&#96;' };
    return map[c];
  });
  const escapedName = (name || slug).replace(/[&"<>'`]/g, (c) => {
    const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;', '`': '&#96;' };
    return map[c];
  });

  switch (renderType) {
    case 'html':
      const escapedContent = content.toString('utf8').replace(/[&"<>'`]/g, (c) => {
        const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;', '`': '&#96;' };
        return map[c];
      });
      return `<div class="artifact-container artifact-html" data-slug="${escapedSlug}">
  <iframe sandbox="allow-scripts" srcdoc="${escapedContent}" class="artifact-iframe" loading="lazy"></iframe>
  <div class="artifact-caption">${escapedName}</div>
</div>`;

    case 'svg':
      const svgContent = content.toString('utf8');
      return `<div class="artifact-container artifact-svg" data-slug="${escapedSlug}">
  <div class="artifact-svg-wrapper">${svgContent}</div>
  <div class="artifact-caption">${escapedName}</div>
</div>`;

    case 'image':
      const base64 = content.toString('base64');
      const mimeType = contentType || 'image/png';
      return `<div class="artifact-container artifact-image" data-slug="${escapedSlug}">
  <img src="data:${mimeType};base64,${base64}" class="artifact-image" loading="lazy" alt="${escapedName}"/>
  <div class="artifact-caption">${escapedName}</div>
</div>`;

    case 'markdown':
      // For now, return a simple placeholder for markdown
      // In the future, we could render it server-side
      const mdContent = content.toString('utf8').slice(0, 200);
      return `<div class="artifact-container artifact-markdown" data-slug="${escapedSlug}">
  <pre>${mdContent}${content.length > 200 ? '...' : ''}</pre>
  <div class="artifact-caption">${escapedName} (markdown)</div>
</div>`;

    default:
      const textContent = content.toString('utf8').slice(0, 200);
      return `<div class="artifact-container artifact-unknown" data-slug="${escapedSlug}">
  <pre>${textContent}${content.length > 200 ? '...' : ''}</pre>
  <div class="artifact-caption">${escapedName} (${renderType || 'unknown'})</div>
</div>`;
  }
}

/**
 * Create the API routes for the extension.
 */
export default (ctx) => ({
  /**
   * GET /api/universal-artifacts/render?slug=<slug>&session=<sessionId>
   * Render an artifact as HTML for inline display.
   */
  'render': {
    GET(request) {
      const url = new URL(request.url);
      const slug = url.searchParams.get('slug');
      const sessionId = url.searchParams.get('session');

      if (!slug) {
        return ctx.fail(400, 'slug parameter required');
      }

      // Get settings for this extension
      const settings = ctx.settings();

      // Try to fetch the artifact
      return ctx.toPromise(
        (async () => {
          const result = await fetchArtifactRaw(slug, settings);
          
          if (!result.ok) {
            if (result.status === 404) {
              return ctx.json({
                html: `<div class="artifact-placeholder" data-slug="${slug}">Artifact deleted</div>`,
                type: 'placeholder',
              });
            }
            return ctx.json({
              html: `<div class="artifact-placeholder" data-slug="${slug}">Server unavailable</div>`,
              type: 'placeholder',
            });
          }

          const artifactInfo = { slug, type: null, name: slug };
          const html = artifactToHtml(artifactInfo, result.content, result.contentType);

          return ctx.json({
            html,
            type: 'rendered',
            contentType: result.contentType,
          });
        })()
      );
    },
  },

  /**
   * GET /api/universal-artifacts/metadata?slug=<slug>
   * Get metadata for an artifact.
   */
  'metadata': {
    GET(request) {
      const url = new URL(request.url);
      const slug = url.searchParams.get('slug');

      if (!slug) {
        return ctx.fail(400, 'slug parameter required');
      }

      const settings = ctx.settings();

      return ctx.toPromise(
        (async () => {
          const result = await fetchArtifactMetadata(slug, settings);
          
          if (!result.ok) {
            return ctx.fail(result.status || 500, result.error);
          }

          return ctx.json(result.artifact);
        })()
      );
    },
  },

  /**
   * GET /api/universal-artifacts/health
   * Check if the artifacts server is running.
   */
  'health': {
    GET(request) {
      const settings = ctx.settings();

      return ctx.toPromise(
        (async () => {
          const result = await checkServerHealth(settings);
          
          if (!result.ok) {
            return ctx.json({ ok: false, error: result.error });
          }

          return ctx.json({ ok: true, health: result.health });
        })()
      );
    },
  },


});
