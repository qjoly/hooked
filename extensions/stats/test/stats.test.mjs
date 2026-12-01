import { describe, it, expect } from 'vitest';
import api from '../api.js';

describe('GET /api/stats', () => {
  const calls = [];
  const routes = api({ json: (v) => v, buildStats: (days) => { calls.push(days); return { days }; } });
  const get = (q) => routes[''].GET(new Request('http://x/api/stats' + q));

  it('reads the range in days, 7 by default, 0 for all', () => {
    expect(get('?range=30')).toEqual({ days: 30 });
    expect(get('')).toEqual({ days: 7 });
    expect(get('?range=all')).toEqual({ days: 0 });
    expect(calls).toEqual([30, 7, 0]);
  });
});
