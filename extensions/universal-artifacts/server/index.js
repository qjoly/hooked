/**
 * Universal Artifacts extension server module.
 * This module provides the extension lifecycle hooks and integrates with hooked's conversation rendering.
 */

import { getArtifactInfoFromToolUse, isArtifactsTool } from '../lib/artifacts.js';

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
export function parseInlineMarkdown(text) {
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
export function escapeHtml(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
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
