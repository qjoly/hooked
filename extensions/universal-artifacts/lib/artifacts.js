/**
 * Universal artifacts detection and scanning from transcript rows.
 * Detects artifacts_create and artifacts_update tool calls and extracts artifact metadata.
 */

const ARTIFACT_TOOLS = new Set(['artifacts_create', 'artifacts_update']);
const SUPPORTED_TYPES = new Set(['html', 'markdown', 'svg', 'image']);

/**
 * Extract artifact info from a tool call or tool result.
 * artifacts_create: input = { name, type, content }, result = { slug, url }
 * artifacts_update: input = { slug, content }, result = { slug, version }
 */
function extractArtifactInfo(toolName, input, result) {
  if (!ARTIFACT_TOOLS.has(toolName)) return null;

  // Extract slug from result (most reliable for create) or input (for update)
  let slug = result?.slug ? String(result.slug) : null;
  if (!slug && input?.slug) {
    slug = String(input.slug);
  }
  if (!slug) return null;

  // Extract type and name from input
  const type = input?.type && SUPPORTED_TYPES.has(input.type) ? input.type : null;
  const name = input?.name ? String(input.name).slice(0, 200) : null;

  return {
    slug,
    type: type || 'unknown',
    name: name || slug,
    toolName,
  };
}

/**
 * Create a scanner that feeds transcript rows and collects artifacts.
 * Same pattern as the existing artifacts extension's artifactScanner.
 */
export function universalArtifactScanner() {
  const bySlug = new Map(); // slug -> { slug, type, name, toolName, at }
  const toolCalls = new Map(); // tool_use_id -> { toolName, input, at }

  return {
    feed(row) {
      const content = row?.message?.content;
      if (row?.isSidechain || !Array.isArray(content)) return;

      // Handle assistant messages with tool_use
      if (row.type === 'assistant') {
        for (const b of content) {
          if (b?.type === 'tool_use' && ARTIFACT_TOOLS.has(b.name)) {
            // Store tool call info with input
            if (b.id) {
              toolCalls.set(b.id, {
                toolName: b.name,
                input: b.input || {},
                at: row.timestamp,
              });
            }
          }
        }
      }
      // Handle user messages with tool_result
      else if (row.type === 'user') {
        for (const b of content) {
          if (b?.type === 'tool_result' && b.tool_use_id) {
            const toolCall = toolCalls.get(b.tool_use_id);
            if (toolCall) {
              // The result contains the slug for create/update operations
              const result = row.toolUseResult;
              if (result && typeof result === 'object') {
                const info = extractArtifactInfo(toolCall.toolName, toolCall.input, result);
                if (info) {
                  // Update with timestamp
                  bySlug.set(info.slug, {
                    slug: info.slug,
                    type: info.type,
                    name: info.name,
                    toolName: toolCall.toolName,
                    at: row.timestamp || toolCall.at,
                  });
                  toolCalls.delete(b.tool_use_id);
                }
              }
            }
          }
        }
      }
    },
    list() {
      return [...bySlug.values()].sort((a, b) => {
        // Sort by timestamp, oldest first
        const ta = a.at || '';
        const tb = b.at || '';
        return ta.localeCompare(tb);
      });
    },
    get(slug) {
      return bySlug.get(slug) || null;
    },
  };
}

/**
 * Scan a complete transcript and return all universal artifacts.
 */
export function artifactsInTranscript(rows) {
  const scanner = universalArtifactScanner();
  for (const row of rows) {
    scanner.feed(row);
  }
  return scanner.list();
}

/**
 * Extract artifact info from a single tool call and result.
 * Used for processing individual messages in the conversation builder.
 */
export function getArtifactInfoFromToolUse(toolName, input, toolUseResult) {
  if (!ARTIFACT_TOOLS.has(toolName)) return null;

  const slug = toolUseResult?.slug ? String(toolUseResult.slug) : null;
  const inputSlug = input?.slug ? String(input.slug) : null;
  const effectiveSlug = slug || inputSlug;

  if (!effectiveSlug) return null;

  const type = input?.type && SUPPORTED_TYPES.has(input.type) ? input.type : null;
  const name = input?.name ? String(input.name).slice(0, 200) : null;

  return {
    slug: effectiveSlug,
    type: type || 'unknown',
    name: name || effectiveSlug,
  };
}

/**
 * Check if a tool name is an artifacts tool.
 */
export function isArtifactsTool(toolName) {
  return ARTIFACT_TOOLS.has(toolName);
}

export { ARTIFACT_TOOLS, SUPPORTED_TYPES };
