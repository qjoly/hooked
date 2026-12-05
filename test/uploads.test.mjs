/*
 * Composer file attachments: the server module (server/uploads.js), its two routes and the
 * message helpers the composer and the bubble share (src/lib/format.js).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatAttachments, splitMessageFiles, splitMessageImages, fmtBytes } from '../src/lib/format.js';

// The routes use the default dir under HOOKED_DIR, read once at import: point it at a tmpdir first.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-uploads-'));
process.env.HOOKED_DATA_DIR = DATA;
const { saveUpload, readUpload, sanitizeUploadName, uploadContentType, UPLOADS_DIR, UPLOAD_MAX_BYTES } = await import('../server/uploads.js');
const { POST } = await import('../src/routes/api/upload-file/+server.js');
const { GET } = await import('../src/routes/api/upload/+server.js');

afterAll(() => fs.rmSync(DATA, { recursive: true, force: true }));

describe('sanitizeUploadName', () => {
  it('keeps a readable name', () => {
    expect(sanitizeUploadName('Rapport final (v2).pdf')).toBe('Rapport final (v2).pdf');
    expect(sanitizeUploadName('été.txt')).toBe('été.txt');
  });
  it('drops directories, control chars and leading dots', () => {
    expect(sanitizeUploadName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeUploadName('C:\\Users\\x\\a.zip')).toBe('a.zip');
    expect(sanitizeUploadName('a\nb\t\u0000c.txt')).toBe('abc.txt');
    expect(sanitizeUploadName('evil\u202Etxt.exe')).toBe('eviltxt.exe');
    expect(sanitizeUploadName('.env')).toBe('env');
    expect(sanitizeUploadName('  spaced   name .md ')).toBe('spaced name .md');
  });
  it('falls back to a name and caps the length, keeping the extension', () => {
    for (const n of ['', '..', '/', null, undefined, '...']) expect(sanitizeUploadName(n)).toBe('file');
    const long = sanitizeUploadName('é'.repeat(300) + '.tar.gz');
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(150);
    expect(long.endsWith('.gz')).toBe(true);
  });
});

describe('saveUpload / readUpload', () => {
  let dir;
  beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-up-')); });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('writes each upload in its own directory under its original name', () => {
    const a = saveUpload(Buffer.from('one'), 'notes.txt', dir);
    const b = saveUpload(Buffer.from('two'), 'notes.txt', dir);
    expect(a.name).toBe('notes.txt');
    expect(a.size).toBe(3);
    expect(path.basename(a.path)).toBe('notes.txt');
    expect(path.dirname(path.dirname(a.path))).toBe(dir);
    expect(path.dirname(a.path)).not.toBe(path.dirname(b.path));
    expect(fs.readFileSync(b.path, 'utf8')).toBe('two');
  });
  it('rejects an empty or oversized file', () => {
    expect(() => saveUpload(Buffer.alloc(0), 'x', dir)).toThrow(expect.objectContaining({ code: 400 }));
    const big = { length: UPLOAD_MAX_BYTES + 1 };
    expect(() => saveUpload(big, 'x', dir)).toThrow(expect.objectContaining({ code: 413 }));
  });
  it('reads back an upload with its type', () => {
    const { path: p } = saveUpload(Buffer.from('%PDF-1.4'), 'doc.pdf', dir);
    const f = readUpload(p, dir);
    expect(f).toMatchObject({ name: 'doc.pdf', contentType: 'application/pdf', inline: true });
    expect(f.buffer.toString()).toBe('%PDF-1.4');
  });
  it('refuses paths outside the dir, traversal and escaping symlinks', () => {
    const outside = path.join(os.tmpdir(), 'hooked-up-outside-' + process.pid + '.txt');
    fs.writeFileSync(outside, 'secret');
    try {
      expect(readUpload(outside, dir)).toBeNull();
      expect(readUpload(path.join(dir, '..', path.basename(outside)), dir)).toBeNull();
      expect(readUpload(dir, dir)).toBeNull();
      const sub = path.dirname(saveUpload(Buffer.from('x'), 'x.txt', dir).path);
      fs.symlinkSync(outside, path.join(sub, 'link.txt'));
      expect(readUpload(path.join(sub, 'link.txt'), dir)).toBeNull();
      expect(readUpload('', dir)).toBeNull();
      expect(readUpload(path.join(dir, 'missing'), dir)).toBeNull();
    } finally { fs.rmSync(outside, { force: true }); }
  });
});

describe('uploadContentType', () => {
  it('never lets HTML, SVG or XML render inline', () => {
    for (const n of ['a.html', 'a.HTM', 'a.svg', 'a.xhtml', 'a.xml']) expect(uploadContentType(n).inline).toBe(false);
  });
  it('shows images, PDF and text inline, downloads the rest', () => {
    expect(uploadContentType('a.png')).toEqual({ contentType: 'image/png', inline: true });
    expect(uploadContentType('main.py')).toEqual({ contentType: 'text/plain; charset=utf-8', inline: true });
    expect(uploadContentType('a.zip')).toEqual({ contentType: 'application/zip', inline: false });
    expect(uploadContentType('blob')).toEqual({ contentType: 'application/octet-stream', inline: false });
  });
});

describe('POST /api/upload-file + GET /api/upload', () => {
  const post = (body, name) => POST({ request: new Request('http://x/api/upload-file', {
    method: 'POST', body, headers: name == null ? {} : { 'X-File-Name': encodeURIComponent(name) },
  }) });
  const get = (p) => GET({ url: new URL('http://x/api/upload?path=' + encodeURIComponent(p)) });

  it('round-trips a file under the uploads dir', async () => {
    const res = await post('hello', 'Résumé 2026.txt');
    expect(res.status).toBe(200);
    const d = await res.json();
    expect(d).toMatchObject({ ok: true, name: 'Résumé 2026.txt', size: 5 });
    expect(d.path.startsWith(UPLOADS_DIR + path.sep)).toBe(true);
    const out = await get(d.path);
    expect(out.status).toBe(200);
    expect(await out.text()).toBe('hello');
    expect(out.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(out.headers.get('content-disposition')).toBe(
      `inline; filename="R_sum_ 2026.txt"; filename*=UTF-8''R%C3%A9sum%C3%A9%202026.txt`);
    expect(out.headers.get('x-content-type-options')).toBe('nosniff');
    expect(out.headers.get('cache-control')).toMatch(/immutable/);
  });
  it('serves HTML and SVG as downloads', async () => {
    for (const n of ['page.html', 'logo.svg']) {
      const { path: p } = await (await post('<script>alert(1)</script>', n)).json();
      expect((await get(p)).headers.get('content-disposition')).toMatch(/^attachment;/);
    }
  });
  it('rejects an empty body and names the body limit on a 413', async () => {
    const empty = await post(new Uint8Array(0), 'a.txt');
    expect(empty.status).toBe(400);
    expect((await empty.json()).error).toBe('empty file');
    const e = Object.assign(new Error('request body size exceeded BODY_SIZE_LIMIT'), { status: 413 });
    const res = await POST({ request: { arrayBuffer: () => Promise.reject(e), headers: new Headers() } });
    expect(res.status).toBe(413);
    expect((await res.json()).error).toMatch(/too large.*BODY_SIZE_LIMIT/);
  });
  it('falls back to a name and 404s outside the dir', async () => {
    const d = await (await post('x', null)).json();
    expect(d.name).toBe('file');
    expect((await get('/etc/hosts')).status).toBe(404);
  });
});

describe('attachment message format', () => {
  const up = '/home/u/.claude/hooked/uploads/mabc12-1a2b3c4d/';
  it('keeps the bare image prefix and puts one line per file first', () => {
    expect(formatAttachments('hi', ['/h/images/a.png'], [])).toBe('/h/images/a.png hi');
    expect(formatAttachments('  look  ', [], [up + 'a.pdf', up + 'b c.zip']))
      .toBe(`Attached file: ${up}a.pdf\nAttached file: ${up}b c.zip\n\nlook`);
    expect(formatAttachments('', ['/h/images/a.png'], [up + 'a.pdf'])).toBe(`Attached file: ${up}a.pdf\n\n/h/images/a.png`);
    expect(formatAttachments('', [], [up + 'a.pdf'])).toBe(`Attached file: ${up}a.pdf`);
  });
  it('splits the files back out of the displayed text', () => {
    const msg = formatAttachments('what is in there?', ['/h/images/a.png'], [up + 'a.pdf', up + 'b c.zip']);
    const f = splitMessageFiles(msg);
    expect(f.files).toEqual([up + 'a.pdf', up + 'b c.zip']);
    expect(splitMessageImages(f.text)).toEqual({ images: ['/h/images/a.png'], text: 'what is in there?' });
  });
  it('leaves other text alone', () => {
    for (const t of ['Attached file: /tmp/a.pdf', 'see Attached file: /x/uploads/a-b/c.txt', 'plain']) {
      expect(splitMessageFiles(t)).toEqual({ files: [], text: t });
    }
  });
  it('formats sizes', () => {
    expect(fmtBytes(812)).toBe('812 B');
    expect(fmtBytes(14 * 1024)).toBe('14 KB');
    expect(fmtBytes(3.2 * 1024 * 1024)).toBe('3.2 MB');
    expect(fmtBytes(42 * 1024 * 1024)).toBe('42 MB');
  });
});
