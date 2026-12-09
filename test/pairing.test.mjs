/*
 * server/pairing.js — one-time pairing codes traded for a device token, and the pairing link.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { createPairCode, listPairCodes, cancelPairCode, exchangePairCode, normalizePairCode, pairingLink, _resetPairing } from '../server/pairing.js';

let made;
const createToken = ({ name, scopes }) => { made.push({ name, scopes }); return { token: 'hkd_x' + made.length, id: 'id' + made.length, name, scopes }; };

beforeEach(() => { _resetPairing(); made = []; });

describe('pairing codes', () => {
  it('creates a code, lists it without the code, and trades it once', () => {
    const c = createPairCode({ name: 'phone', scopes: ['drive'] });
    expect(c.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(c.scopes).toEqual(['read', 'drive']);
    expect(listPairCodes()).toEqual([{ id: c.id, name: 'phone', scopes: ['read', 'drive'], expiresAt: c.expiresAt }]);
    const r = exchangePairCode({ code: c.code.toLowerCase().replace('-', ' ') }, { createToken });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, token: 'hkd_x1', name: 'phone', scopes: ['read', 'drive'] });
    expect(listPairCodes()).toEqual([]);
    expect(exchangePairCode({ code: c.code }, { createToken }).status).toBe(401);
  });

  it('lets the app name the device and defaults to read', () => {
    const c = createPairCode({});
    const r = exchangePairCode({ code: c.code, name: ' Pixel ' }, { createToken });
    expect(made).toEqual([{ name: 'Pixel', scopes: ['read'] }]);
    expect(r.body.name).toBe('Pixel');
  });

  it('counts failures and honours the limiter', () => {
    const fails = [];
    expect(exchangePairCode({ code: 'AAAA-AAAA' }, { ip: '1.2.3.4', createToken, fail: (ip) => fails.push(ip) }).status).toBe(401);
    expect(fails).toEqual(['1.2.3.4']);
    const r = exchangePairCode({ code: 'AAAA-AAAA' }, { createToken, gate: () => ({ allowed: false, retryAfter: 42 }) });
    expect(r.status).toBe(429);
    expect(r.headers['Retry-After']).toBe('42');
    expect(exchangePairCode(null, { createToken }).status).toBe(400);
  });

  it('keeps the code when the token cannot be made', () => {
    const c = createPairCode({});
    const r = exchangePairCode({ code: c.code }, { createToken: () => { throw new Error('too many tokens'); } });
    expect(r.status).toBe(409);
    expect(listPairCodes()).toHaveLength(1);
    expect(cancelPairCode(c.id)).toBe(true);
    expect(listPairCodes()).toHaveLength(0);
  });

  it('normalizes codes', () => {
    expect(normalizePairCode('abcd efgh')).toBe('ABCD-EFGH');
    expect(normalizePairCode('ABCD-EFG')).toBeNull();
    expect(normalizePairCode('ABCD-EFG0')).toBeNull();
  });

  it('builds the pairing link from the public origin', () => {
    expect(pairingLink('https://hub.example', 'ABCD-EFGH')).toBe('hooked://connect?host=hub.example&port=443&https=1&code=ABCD-EFGH');
    expect(pairingLink('http://10.0.0.2:4123', 'ABCD-EFGH')).toBe('hooked://connect?host=10.0.0.2&port=4123&code=ABCD-EFGH');
    expect(pairingLink('http://[fd00::1]:4123', 'ABCD-EFGH')).toBe('hooked://connect?host=fd00%3A%3A1&port=4123&code=ABCD-EFGH');
  });
});
