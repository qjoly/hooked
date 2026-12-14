/**
 * Universal artifacts detection and scanning from transcript rows.
 * Detects artifacts_create and artifacts_update tool calls and extracts artifact metadata.
 */

const ARTIFACT_TOOLS = new Set(['artifacts_create', 'artifacts_update']);
const SUPPORTED_TYPES = new Set(['html', 'markdown', 'svg', 'image']);

/**
 * MCP-exposed tools are prefixed `mcp__<server>__<tool>` (pi, Claude Code, …):
 * normalize to the bare tool name so `mcp__artifacts__artifacts_create` matches.
 */
function baseToolName(toolName) {
  if (typeof toolName !== 'string') return toolName;
  if (toolName.startsWith('mcp__')) return toolName.split('__').pop();
  return toolName;
}

/**
 * A tool result as transcripts record it, as an object (null when there is none): an object
 * already, its JSON text (Claude Code, for an MCP tool that returns structured content, as the
 * artifacts server does), or content blocks holding that text (pi, MCP servers without
 * structured content).
 */
function resultObject(value) {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const v = item?.type === 'text' ? resultObject(item.text) : null;
      if (v) return v;
    }
    return null;
  }
  return value && typeof value === 'object' ? value : null;
}

// Claude Code writes the result to `row.toolUseResult`; pi leaves it in `message.content`.
function resultFromToolResultRow(row, block) {
  return resultObject(row?.toolUseResult) || resultObject(block?.content ?? row?.message?.content);
}

/**
 * Extract artifact info from a tool call or tool result.
 * artifacts_create: input = { name, type, content }, result = { slug, url }
 * artifacts_update: input = { slug, content }, result = { slug, version }
 * The result's `url` is not kept: the apps open hooked's content route (artifactViewUrl).
 */
function extractArtifactInfo(toolName, input, result) {
  if (!ARTIFACT_TOOLS.has(baseToolName(toolName))) return null;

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
      if (row?.isSidechain) return;
      const msg = row?.message;
      const content = msg?.content;

      const storeResult = (toolUseId, resultRow, block) => {
        const toolCall = toolCalls.get(toolUseId);
        if (!toolCall) return;
        // The result contains the slug for create/update operations
        const result = resultFromToolResultRow(resultRow, block);
        if (!result || typeof result !== 'object') return;
        const info = extractArtifactInfo(toolCall.toolName, toolCall.input, result);
        if (!info) return;
        // an update carries no name/type: keep the ones the create recorded
        const prev = bySlug.get(info.slug);
        bySlug.set(info.slug, {
          slug: info.slug,
          type: info.type !== 'unknown' || !prev ? info.type : prev.type,
          name: info.name !== info.slug || !prev ? info.name : prev.name,
          toolName: toolCall.toolName,
          at: resultRow?.timestamp || toolCall.at,
        });
        toolCalls.delete(toolUseId);
      };

      const role = msg?.role;
      const isAssistant = row.type === 'assistant' || (row.type === 'message' && role === 'assistant');
      const isUser = row.type === 'user' || (row.type === 'message' && (role === 'user' || role === 'toolResult'));

      // Assistant messages with tool calls: claude (`tool_use` + `input`), pi (`toolCall` + `arguments`)
      if (isAssistant && Array.isArray(content)) {
        for (const b of content) {
          if ((b?.type === 'tool_use' || b?.type === 'toolCall') && ARTIFACT_TOOLS.has(baseToolName(b.name)) && b.id) {
            toolCalls.set(b.id, {
              toolName: b.name,
              input: b.input ?? b.arguments ?? {},
              at: row.timestamp,
            });
          }
        }
        return;
      }

      if (isUser) {
        // pi transcript: the result is a whole message with role "toolResult" and toolCallId
        if (role === 'toolResult' && msg.toolCallId) {
          storeResult(msg.toolCallId, row, { content: msg.content });
          return;
        }
        // claude transcript: tool_result blocks inside a user message
        if (Array.isArray(content)) {
          for (const b of content) {
            if (b?.type === 'tool_result' && b.tool_use_id) storeResult(b.tool_use_id, row, b);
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
  if (!ARTIFACT_TOOLS.has(baseToolName(toolName))) return null;

  const result = resultObject(toolUseResult);

  const slug = result?.slug ? String(result.slug) : null;
  const inputSlug = input?.slug ? String(input.slug) : null;
  const effectiveSlug = slug || inputSlug;

  if (!effectiveSlug) return null;

  const type = input?.type && SUPPORTED_TYPES.has(input.type) ? input.type : null;
  const name = input?.name ? String(input.name).slice(0, 200) : null;

  return {
    slug: effectiveSlug,
    type: type || 'unknown',
    name: name || effectiveSlug,
    ...(result?.url ? { url: String(result.url) } : {}),
  };
}

/**
 * Check if a tool name is an artifacts tool.
 */
export function isArtifactsTool(toolName) {
  return ARTIFACT_TOOLS.has(baseToolName(toolName));
}

/**
 * hooked's own HTTP port by default (server/config.js: HOOKED_PORT, default 4123). The artifact
 * view URL points back at hooked (see artifactViewUrl), never at the artifacts server directly.
 */
export const DEFAULT_HOOKED_PORT = 4123;

/**
 * The URL the apps open in their web view for an artifact: hooked's own content route (api.js),
 * which fetches it from the artifacts server with the account's token. Whatever URL a tool result
 * hands out cannot be opened instead: the artifacts server's routes all need that token, which a
 * native web view cannot send, and its result URL (/app/artifacts/<slug>) names a web app it no
 * longer has.
 */
export function artifactViewUrl(slug, hookedPort = DEFAULT_HOOKED_PORT) {
  return `http://127.0.0.1:${hookedPort}/api/universal-artifacts/content?slug=${encodeURIComponent(slug)}`;
}

export { ARTIFACT_TOOLS, SUPPORTED_TYPES, baseToolName };
