/*
 * Pasted image uploads: the error the route returns when the body limit bites.
 */
import { describe, it, expect } from 'vitest';
import { POST } from '../src/routes/api/upload-image/+server.js';

describe('POST /api/upload-image', () => {
  const req = (json) => ({ json });
  it('names the body limit when adapter-node rejects the payload', async () => {
    const e = Object.assign(new Error('request body size exceeded BODY_SIZE_LIMIT'), { status: 413 });
    const res = await POST({ request: req(() => Promise.reject(e)) });
    expect(res.status).toBe(413);
    expect((await res.json()).error).toMatch(/too large.*BODY_SIZE_LIMIT/);
  });
  it('rejects a malformed body and a missing image', async () => {
    expect((await POST({ request: req(() => Promise.reject(new SyntaxError('bad'))) })).status).toBe(400);
    const res = await POST({ request: req(() => Promise.resolve({})) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid image');
  });
});
