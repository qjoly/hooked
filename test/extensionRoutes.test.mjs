// server/extensions.js matchRoute: an api.js map's exact keys, then its prefix keys (`'x/*'`).
import { describe, it, expect } from 'vitest';
import { matchRoute } from '../server/extensions.js';

const routes = { '': 1, nodes: 2, 'tunnel/*': 3, 'tunnel/leave': 4, 'cross/*': 5, 'cross/deep/*': 6 };
const m = (rest) => { const r = matchRoute(routes, rest); return r && [r.route, r.params.path]; };

describe('extension route matching', () => {
  it('prefers an exact key', () => {
    expect(m('')).toEqual([1, undefined]);
    expect(m('nodes')).toEqual([2, undefined]);
    expect(m('tunnel/leave')).toEqual([4, undefined]);
  });
  it('falls back to the longest prefix, with the rest of the path', () => {
    expect(m('tunnel/abc/chunk')).toEqual([3, 'abc/chunk']);
    expect(m('cross/laptop/api/sessions')).toEqual([5, 'laptop/api/sessions']);
    expect(m('cross/deep/x')).toEqual([6, 'x']);
  });
  it('never matches the bare prefix, an unknown path or a dot segment', () => {
    expect(m('tunnel')).toBeNull();
    expect(m('tunnel/')).toBeNull();
    expect(m('other')).toBeNull();
    expect(m('cross/../nodes')).toBeNull();
    expect(m('cross/./x')).toBeNull();
  });
});
