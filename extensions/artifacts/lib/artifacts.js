/*
 * The claude.ai artifacts a Claude Code session handed to the user, read from its transcript rows:
 * what the Artifact tool wrote (its structured result names the artifact and its title), and the
 * artifact links of Claude's replies (a doc of the Docs connector, a design, slides…). A link the
 * user pasted, or one a tool only read, is not something the session produced: it is left out.
 */

const LINK = /https:\/\/claude\.ai\/(?:(?:code\/)?artifact|design\/p)\/[A-Za-z0-9_-]{8,}/g;
const LABELLED_LINK = /\[([^\]\n]{1,200})\]\((https:\/\/claude\.ai\/[^)\s]+)\)/g;

const linkIn = (s) => (typeof s === 'string' ? s.match(LINK)?.[0] ?? null : null);

// A write names the artifact at the top of its result (publish, create from a type: `url`,
// `title`) or under `written` (an asset uploaded or deleted). A read names it nowhere there.
function writtenArtifact(result) {
  if (!result || typeof result !== 'object') return null;
  const url = linkIn(result.url) ?? linkIn(result.written?.url);
  if (!url) return null;
  return { url, title: typeof result.title === 'string' && result.title.trim() ? result.title.trim() : null };
}

/** Feeds transcript rows one at a time, so a growing transcript is never read twice. */
export function artifactScanner() {
  const byUrl = new Map();
  const artifactCalls = new Set();
  // The Artifact tool's own title wins; a link's label only names an artifact that has none.
  const remember = (url, title, at, authoritative) => {
    const a = byUrl.get(url) ?? { url, title: null, at: at ?? null };
    if (title && (authoritative || !a.title)) a.title = title;
    byUrl.set(url, a);
  };
  const linksOfReply = (text, at) => {
    const labels = new Map();
    for (const [, label, href] of text.matchAll(LABELLED_LINK)) {
      const url = linkIn(href);
      if (url && !labels.has(url)) labels.set(url, label.trim());
    }
    for (const [url] of text.matchAll(LINK)) remember(url, labels.get(url), at, false);
  };
  return {
    feed(row) {
      const content = row?.message?.content;
      if (row?.isSidechain || !Array.isArray(content)) return;
      for (const b of content) {
        if (row.type === 'assistant' && b?.type === 'tool_use' && b.name === 'Artifact') artifactCalls.add(b.id);
        else if (row.type === 'assistant' && b?.type === 'text' && typeof b.text === 'string') linksOfReply(b.text, row.timestamp);
        else if (row.type === 'user' && b?.type === 'tool_result' && artifactCalls.has(b.tool_use_id)) {
          const w = writtenArtifact(row.toolUseResult);
          if (w) remember(w.url, w.title, row.timestamp, true);
        }
      }
    },
    list() {
      return [...byUrl.values()].map((a) => ({ ...a }));
    },
  };
}

export function artifactsInTranscript(rows) {
  const scanner = artifactScanner();
  for (const row of rows) scanner.feed(row);
  return scanner.list();
}
