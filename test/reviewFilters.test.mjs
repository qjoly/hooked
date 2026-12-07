/*
 * Review filters (src/lib/reviewFilters.js): the toggles extensions add to the Review lens's file
 * rail (contributes.reviewFilter). Checked here: only active extensions contribute, `match` takes
 * one pattern or several, and a path is matched inside its project, so a project that lives under
 * a `tests/` folder does not have every file hidden.
 */
import { describe, it, expect } from 'vitest';
import { reviewFilters, filterMatches } from '../src/lib/reviewFilters.js';

const ext = (id, reviewFilter, active = true) => ({ id, active, reviewFilter });

describe('reviewFilters', () => {
  it('lists the filters of the active extensions, keyed by extension and filter', () => {
    const list = [
      ext('hide-tests', [{ id: 'tests', label: 'Hide tests', match: 'x' }]),
      ext('off-one', [{ id: 'docs', label: 'Hide docs', match: 'y' }], false),
      ext('no-filter', undefined),
    ];
    expect(reviewFilters(list).map((f) => [f.key, f.label])).toEqual([['hide-tests:tests', 'Hide tests']]);
  });

  it('takes one pattern or a list of them', () => {
    const [one, many] = reviewFilters([ext('a', [{ id: 'one', label: 'One', match: '\\.snap$' }, { id: 'many', label: 'Many', match: ['^a/', '^b/'] }])]);
    expect(filterMatches(one, 'x.snap')).toBe(true);
    expect(filterMatches(many, 'b/x.js')).toBe(true);
    expect(filterMatches(many, 'c/x.js')).toBe(false);
  });
});

describe('filterMatches', () => {
  const [tests] = reviewFilters([ext('a', [{ id: 'tests', label: 'T', match: '(^|/)tests?/' }])]);

  it('matches the path inside the project, not the folders above it', () => {
    expect(filterMatches(tests, '/home/me/tests/app/src/main.js', '/home/me/tests/app')).toBe(false);
    expect(filterMatches(tests, '/home/me/tests/app/test/main.test.js', '/home/me/tests/app')).toBe(true);
    expect(filterMatches(tests, '/home/me/tests/app/test/x.js', '/home/me/tests/app/')).toBe(true);
  });

  it('matches the whole path of a file outside the project', () => {
    expect(filterMatches(tests, '/elsewhere/test/x.js', '/home/me/app')).toBe(true);
    expect(filterMatches(tests, '/home/me/application/x.js', '/home/me/app')).toBe(false);
  });
});
