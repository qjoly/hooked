/*
 * The web app (server/webApp.js): the desktop app built to wasm, served at / from disk. Any app
 * path loads the page, a missing asset is a 404 rather than the page, nothing outside the build
 * folder is reachable, and the wasm goes out gzipped with a validator.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { webAppResponse } from '../server/webApp.js';

let dir;
let saved;

const get = (pathname, headers = {}, method = 'GET') =>
  webAppResponse(new Request(`http://localhost${pathname}`, { method, headers }), pathname);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-web-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>hooked</title>');
  fs.writeFileSync(path.join(dir, 'app.js'), 'export default 1;');
  fs.writeFileSync(path.join(dir, 'app_bg.wasm'), Buffer.alloc(64 * 1024, 7));
  fs.writeFileSync(path.join(path.dirname(dir), 'secret.txt'), 'no');
  saved = process.env.HOOKED_WEB_DIR;
  process.env.HOOKED_WEB_DIR = dir;
});
afterEach(() => {
  if (saved === undefined) delete process.env.HOOKED_WEB_DIR;
  else process.env.HOOKED_WEB_DIR = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('webAppResponse', () => {
  it('serves the page at / and at any app path, such as a session link', async () => {
    for (const p of ['/', '/session/abc-123', '/stats']) {
      const res = await get(p);
      expect(res.status, p).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/^text\/html/);
      expect(await res.text()).toContain('<title>hooked</title>');
    }
  });

  it('serves the build files with their type', async () => {
    const js = await get('/app.js');
    expect(js.headers.get('content-type')).toMatch(/^text\/javascript/);
    expect(await js.text()).toBe('export default 1;');
    expect((await get('/app_bg.wasm')).headers.get('content-type')).toBe('application/wasm');
  });

  it('serves the page icon as an image, not as a download', async () => {
    fs.writeFileSync(path.join(dir, 'icon.png'), Buffer.alloc(16, 1));
    fs.writeFileSync(path.join(dir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    expect((await get('/icon.png')).headers.get('content-type')).toBe('image/png');
    expect((await get('/icon.svg')).headers.get('content-type')).toBe('image/svg+xml');
  });

  it('answers 404 for a missing file rather than the page', async () => {
    expect((await get('/app_bg.missing.wasm')).status).toBe(404);
  });

  it('never reads outside the build folder', async () => {
    for (const p of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt']) {
      const res = await get(p);
      expect(res.status, p).not.toBe(200);
    }
  });

  it('gzips when the client accepts it', async () => {
    const res = await get('/app_bg.wasm', { 'accept-encoding': 'gzip, br' });
    expect(res.headers.get('content-encoding')).toBe('gzip');
    const body = gunzipSync(Buffer.from(await res.arrayBuffer()));
    expect(body.length).toBe(64 * 1024);
  });

  it('answers 304 while the file is unchanged, and a new validator once it is rebuilt', async () => {
    const first = await get('/app_bg.wasm');
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();
    expect((await get('/app_bg.wasm', { 'if-none-match': etag })).status).toBe(304);
    fs.writeFileSync(path.join(dir, 'app_bg.wasm'), Buffer.alloc(32, 1));
    const rebuilt = await get('/app_bg.wasm', { 'if-none-match': etag });
    expect(rebuilt.status).toBe(200);
    expect(rebuilt.headers.get('etag')).not.toBe(etag);
  });

  it('sends headers only for HEAD', async () => {
    const res = await get('/app.js', {}, 'HEAD');
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
  });

  it('leaves other methods to the API', async () => {
    expect(await get('/', {}, 'POST')).toBeNull();
  });

  it('says how to build the app when it is not built', async () => {
    fs.rmSync(path.join(dir, 'index.html'));
    const res = await get('/');
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('mise run build-web');
  });
});
