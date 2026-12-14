/**
 * Universal Artifacts extension server module.
 * This module provides the extension lifecycle hooks and integrates with hooked's conversation rendering.
 */

import { artifactsInTranscript, getArtifactInfoFromToolUse, isArtifactsTool } from '../lib/artifacts.js';
import { fetchArtifactRaw, fetchArtifactMetadata, checkServerHealth, getArtifactUrl } from '../lib/client.js';

/**
 * Parse markdown to HTML using only Node stdlib.
 * Supports a simple subset: headers, bold, italic, links, code blocks, lists.
 */
export function renderMarkdown(content) {
  if (typeof content !== 'string') return '';

  let html = '';
  const lines = content.split('\n');

  // Track if we're in a code block
  let inCodeBlock = false;
  let inList = false;
  let listType = ''; // 'ul' or 'ol'

  for (const line of lines) {
    const trimmed = line.trim();

    // Handle code blocks
    if (trimmed.startsWith('```')) {
      if (inCodeBlock) {
        html += '</pre></code>\n';
        inCodeBlock = false;
      } else {
        const lang = trimmed.slice(3).trim();
        html += `<code><pre class="language-${lang}">`;
        inCodeBlock = true;
      }
      continue;
    }

    if (inCodeBlock) {
      html += escapeHtml(trimmed) + '\n';
      continue;
    }

    // Handle lists
    const listMatch = trimmed.match(/^([\s]*)([\-*+]|\d+\.)\s+(.*)/);
    if (listMatch) {
      const indent = listMatch[1];
      const marker = listMatch[2];
      const text = listMatch[3];

      const isOrdered = /^\d+\.$/.test(marker);
      const currentListType = isOrdered ? 'ol' : 'ul';

      if (!inList) {
        html += `<${currentListType}>\n`;
        inList = true;
        listType = currentListType;
      } else if (currentListType !== listType) {
        // Switching list types
        html += `</${listType}>\n<${currentListType}>\n`;
        listType = currentListType;
      }

      html += `<li>${parseInlineMarkdown(text)}</li>\n`;
      continue;
    }

    // Close list if we were in one
    if (inList) {
      html += `</${listType}>\n`;
      inList = false;
      listType = '';
    }

    // Handle headers
    const headerMatch = trimmed.match(/^(#+)\s+(.*)/);
    if (headerMatch) {
      const level = Math.min(6, headerMatch[1].length);
      html += `<h${level}>${parseInlineMarkdown(headerMatch[2])}</h${level}>\n`;
      continue;
    }

    // Handle horizontal rule
    if (trimmed.match(/^[-_*]{3,}$/)) {
      html += '<hr>\n';
      continue;
    }

    // Handle blockquotes
    if (trimmed.startsWith('> ')) {
      html += `<blockquote>${parseInlineMarkdown(trimmed.slice(2))}</blockquote>\n`;
      continue;
    }

    // Handle empty lines
    if (trimmed === '') {
      // Only add paragraph break if we have content
      if (html && !html.endsWith('\n')) {
        html += '</p>\n';
      }
      continue;
    }

    // Regular paragraph
    if (!html.endsWith('<p>') && html && !html.endsWith('\n')) {
      // Close previous paragraph if needed
      html += '</p>\n';
    }
    if (!html.includes('<p>') || html.endsWith('\n')) {
      html += '<p>';
    } else {
      html += ' ';
    }
    html += parseInlineMarkdown(line);
  }

  // Close any open tags
  if (inCodeBlock) {
    html += '</pre></code>\n';
  }
  if (inList) {
    html += `</${listType}>\n`;
  }
  if (html.includes('<p>') && !html.endsWith('</p>')) {
    html += '</p>\n';
  }

  return html;
}

/**
 * Parse inline markdown (within a paragraph).
 */
function parseInlineMarkdown(text) {
  if (typeof text !== 'string') return '';

  // Escape first, then apply the markdown substitutions: escaping afterwards would escape the
  // tags the substitutions just inserted (<strong> became &lt;strong&gt;).
  text = escapeHtml(text);

  // Handle inline code
  text = text.replace(/`([^`]+)`/g, '<code>$1</code>');

  // Handle bold
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

  // Handle italic
  text = text.replace(/\*([^*]+)\*/g, '<em>$1</em>');

  // Handle strikethrough
  text = text.replace(/~~([^~]+)~~/g, '<s>$1</s>');

  // Handle links
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');

  return text;
}

/**
 * Escape HTML special characters.
 */
function escapeHtml(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Decode markdown content from base64 or buffer.
 */
function decodeContent(content, contentType) {
  if (Buffer.isBuffer(content)) {
    return content.toString('utf8');
  }
  if (typeof content === 'string') {
    // Check if it's base64
    if (contentType === 'application/octet-stream' || contentType?.startsWith('text/')) {
      // Try to decode as utf8
      try {
        return Buffer.from(content, 'base64').toString('utf8');
      } catch {
        return content;
      }
    }
    return content;
  }
  return '';
}

/**
 * Get the render type for an artifact.
 * Returns 'html', 'svg', 'image', or 'markdown'
 */
function getRenderType(artifactType, contentType) {
  if (artifactType) {
    return artifactType;
  }
  if (contentType) {
    if (contentType.includes('html')) return 'html';
    if (contentType.includes('svg')) return 'svg';
    if (contentType.includes('image')) return 'image';
    if (contentType.includes('markdown') || contentType.includes('text/markdown')) return 'markdown';
    if (contentType.includes('text/html')) return 'html';
  }
  return null;
}

/**
 * Render an artifact for inline display.
 * Returns HTML string or null if cannot render.
 */
export async function renderArtifact(artifactInfo, settings) {
  const { slug, type: artifactType, name } = artifactInfo;
  if (!slug) return null;

  // Try to fetch the raw content
  const result = await fetchArtifactRaw(slug, settings);

  if (!result.ok) {
    // Server not running or artifact not found
    if (result.status === 404) {
      return {
        html: `<div class="artifact-placeholder" data-slug="${escapeHtml(slug)}">
  <span class="artifact-icon">📄</span>
  <span class="artifact-name">${escapeHtml(name || slug)}</span>
  <span class="artifact-status">Deleted</span>
</div>`,
        type: 'placeholder',
      };
    }
    // Connection error
    return {
      html: `<div class="artifact-placeholder" data-slug="${escapeHtml(slug)}">
  <span class="artifact-icon">📄</span>
  <span class="artifact-name">${escapeHtml(name || slug)}</span>
  <span class="artifact-status">Server unavailable</span>
</div>`,
      type: 'placeholder',
    };
  }

  const content = decodeContent(result.content, result.contentType);
  const renderType = getRenderType(artifactType, result.contentType);

  switch (renderType) {
    case 'html':
      // Sanitize HTML by wrapping in iframe
      return {
        html: `<div class="artifact-container artifact-html" data-slug="${escapeHtml(slug)}">
  <iframe
    sandbox="allow-scripts"
    srcdoc="${escapeHtmlForSrcdoc(content)}"
    class="artifact-iframe"
    loading="lazy"
  ></iframe>
  <div class="artifact-caption">${escapeHtml(name || slug)}</div>
</div>`,
        type: 'html',
      };

    case 'svg':
      // SVG can be inlined directly
      return {
        html: `<div class="artifact-container artifact-svg" data-slug="${escapeHtml(slug)}">
  <div class="artifact-svg-wrapper">
    ${content}
  </div>
  <div class="artifact-caption">${escapeHtml(name || slug)}</div>
</div>`,
        type: 'svg',
      };

    case 'image':
      // Try to determine image format from content
      let mimeType = 'image/png';
      if (result.contentType) {
        mimeType = result.contentType;
      } else if (Buffer.isBuffer(result.content)) {
        // Sniff the content
        const buffer = result.content;
        if (buffer.length >= 8) {
          if (buffer[0] === 0x89 && buffer[1] === 0x50) mimeType = 'image/png';
          else if (buffer[0] === 0xFF && buffer[1] === 0xD8) mimeType = 'image/jpeg';
          else if (buffer[0] === 0x47 && buffer[1] === 0x49) mimeType = 'image/gif';
          else if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46) mimeType = 'image/webp';
        }
      }

      // Use data URL for small images, or proxy URL for large ones
      // For now, use data URL
      let src;
      if (Buffer.isBuffer(result.content)) {
        src = `data:${mimeType};base64,${result.content.toString('base64')}`;
      } else if (typeof content === 'string') {
        // Assume it's already base64 or the raw content
        src = `data:${mimeType};base64,${content}`;
      } else {
        // Try to get URL
        const url = await getArtifactUrl(slug, settings);
        src = url;
      }

      return {
        html: `<div class="artifact-container artifact-image" data-slug="${escapeHtml(slug)}">
  <img
    src="${escapeHtml(src)}"
    class="artifact-image"
    loading="lazy"
    alt="${escapeHtml(name || slug)}"
  />
  <div class="artifact-caption">${escapeHtml(name || slug)}</div>
</div>`,
        type: 'image',
      };

    case 'markdown':
      // Render markdown to HTML
      const rendered = renderMarkdown(content);
      return {
        html: `<div class="artifact-container artifact-markdown" data-slug="${escapeHtml(slug)}">
  <div class="artifact-markdown-content">${rendered}</div>
  <div class="artifact-caption">${escapeHtml(name || slug)}</div>
</div>`,
        type: 'markdown',
      };

    default:
      // Unknown type - show as text
      const displayContent = content.length > 500 ? content.slice(0, 500) + '...' : content;
      return {
        html: `<div class="artifact-container artifact-unknown" data-slug="${escapeHtml(slug)}">
  <pre>${escapeHtml(displayContent)}</pre>
  <div class="artifact-caption">${escapeHtml(name || slug)} (${escapeHtml(renderType || 'unknown')})</div>
</div>`,
        type: 'unknown',
      };
  }
}

/**
 * Escape HTML for use in srcdoc attribute.
 * srcdoc requires proper escaping of quotes and angle brackets.
 */
function escapeHtmlForSrcdoc(html) {
  if (typeof html !== 'string') return '';
  return html
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
    .replace(/`/g, '&#96;');
}

/**
 * Get artifact info from a tool use for the conversation builder.
 * This is the main integration point with hooked's conversation rendering.
 * 
 * Returns object with artifact property (containing { slug, type, name, toolName }) or null.
 */
export function getArtifactPart(toolName, input, toolUseResult, cwd) {
  if (!isArtifactsTool(toolName)) return null;

  const info = getArtifactInfoFromToolUse(toolName, input, toolUseResult);
  if (!info) return null;

  // Return a simple object that can be serialized in the conversation JSON
  return {
    artifact: {
      slug: info.slug,
      type: info.type,
      name: info.name,
      toolName,
    },
  };
}

/**
 * Extension lifecycle: start
 */
export default {
  start(ctx) {
    // Store the ctx for later use
    this.ctx = ctx;
    
    // Log that the extension is loaded
    ctx.log?.('info', 'Universal Artifacts extension loaded');
  },
  
  stop() {
    // Cleanup
    this.ctx = null;
  },
  
  /**
   * Apply settings changes.
   */
  applySettings(values) {
    // Settings are handled by the core, we just need to update our internal state
    this.currentSettings = values;
  },
  
  /**
   * Check if the extension is available.
   */
  available() {
    return true;
  },
};
