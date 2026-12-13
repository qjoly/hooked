/*
 * The universal artifacts of a transcript file, read incrementally: the UI asks again every time
 * the session moves, and a long transcript weighs megabytes. Each file keeps its scanner and the
 * offset it has read up to; only the complete lines appended since are parsed.
 * Same pattern as the `artifacts` extension's server/transcript.js.
 */
import fs from 'node:fs';
import { universalArtifactScanner } from '../lib/artifacts.js';

const MAX_FILES = 100;
const scans = new Map(); // transcript path → { scanner, offset }

// The web app of the artifacts server, where an artifact is viewed (SPEC §7, default port).
export const ARTIFACTS_UI = 'http://127.0.0.1:4790';

function appendedLines(file, from, size) {
  const buf = Buffer.alloc(size - from);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, buf.length, from);
  } finally {
    fs.closeSync(fd);
  }
  // A line still being written has no newline yet: it is read on the next call.
  const end = buf.lastIndexOf(0x0a);
  return end < 0 ? { lines: [], read: 0 } : { lines: buf.subarray(0, end).toString('utf8').split('\n'), read: end + 1 };
}

export function transcriptUniversalArtifacts(file) {
  let size;
  try {
    size = fs.statSync(file).size;
  } catch {
    scans.delete(file);
    return [];
  }
  let scan = scans.get(file);
  if (!scan || size < scan.offset) {
    scan = { scanner: universalArtifactScanner(), offset: 0 };
    if (scans.size >= MAX_FILES) scans.delete(scans.keys().next().value);
    scans.set(file, scan);
  }
  if (size > scan.offset) {
    const { lines, read } = appendedLines(file, scan.offset, size);
    for (const line of lines) {
      if (!line) continue;
      try {
        scan.scanner.feed(JSON.parse(line));
      } catch {
        // Not a JSON line (a torn write): nothing of an artifact to read in it.
      }
    }
    scan.offset += read;
  }
  return scan.scanner.list().map((a) => ({
    slug: a.slug,
    type: a.type,
    name: a.name,
    at: a.at || null,
    url: a.url || `${ARTIFACTS_UI}/artifact/${a.slug}`,
  }));
}
