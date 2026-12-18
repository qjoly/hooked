/*
 * The PDFs of a transcript file, read incrementally: the lens asks again every time the session
 * moves, and a long transcript weighs megabytes. Each file keeps its scanner and the offset it has
 * read up to; only the complete lines appended since are parsed. Same pattern as the artifacts
 * extensions' server/transcript.js (an extension cannot import another's files).
 */
import fs from 'node:fs';
import { pdfScanner } from '../lib/pdfs.js';

const MAX_FILES = 100;
const scans = new Map(); // transcript path → { scanner, offset }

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

/** `[{ path, at }]`, oldest last mention first. */
export function transcriptPdfs(file) {
  let size;
  try {
    size = fs.statSync(file).size;
  } catch {
    scans.delete(file);
    return [];
  }
  let scan = scans.get(file);
  if (!scan || size < scan.offset) {
    scan = { scanner: pdfScanner(), offset: 0 };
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
        // Not a JSON line (a torn write): no tool call to read in it.
      }
    }
    scan.offset += read;
  }
  return scan.scanner.list();
}
