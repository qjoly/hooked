// src/lib/server/origin.js: the scheme and host handed back in enrolment and pairing links.
import { describe, it, expect } from 'vitest';
import { publicOrigin } from '../src/lib/server/origin.js';

const ev = (headers, url = 'https://localhost:4301/api/x') => ({ url: new URL(url), request: new Request(url, { headers }) });

describe('publicOrigin', () => {
  it('trusts the proxy headers first', () => {
    expect(publicOrigin(ev({ host: 'localhost:4301', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'hub.example' }))).toBe('https://hub.example');
  });
  it('takes the scheme of a same-host Origin (adapter-node assumes https)', () => {
    expect(publicOrigin(ev({ host: 'localhost:4301', origin: 'http://localhost:4301' }))).toBe('http://localhost:4301');
    expect(publicOrigin(ev({ host: 'localhost:4301', origin: 'http://evil.example' }))).toBe('https://localhost:4301');
  });
  it('falls back to the URL', () => {
    expect(publicOrigin(ev({ host: 'localhost:4301' }, 'http://localhost:4301/x'))).toBe('http://localhost:4301');
  });
});
