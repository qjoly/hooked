/*
 * What Hide tests hides: the patterns of its manifest, run the way the Review lens runs them
 * (paths relative to the project). A false positive hides code under review, so the near misses
 * (specs, docs, "latest", "contest") are pinned as much as the test files.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { reviewFilters, filterMatches } from '../../../src/lib/reviewFilters.js';

const manifest = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'extension.json'), 'utf8'));
const [filter] = reviewFilters([{ ...manifest, active: true, reviewFilter: manifest.contributes.reviewFilter }]);
const hidden = (file) => filterMatches(filter, '/repo/' + file, '/repo');

describe('hide-tests', () => {
  it.each([
    'test/agentState.test.mjs',
    'test/fixtures/projects/a.jsonl',
    'extensions/cron/test/cron.test.mjs',
    'src/app/foo.component.spec.ts',
    'src/lib/format.test.js',
    'src/__tests__/Button.jsx',
    'src/__snapshots__/Button.test.tsx.snap',
    'src/__mocks__/api.js',
    'e2e/login.e2e.ts',
    'pkg/server/handler_test.go',
    'pkg/server/testdata/golden.json',
    'tests/test_api.py',
    'app/test_models.py',
    'conftest.py',
    'spec/models/user_spec.rb',
    'Lucca.Core.Tests/UserServiceTests.cs',
    'src/Lucca.Core.UnitTests/Foo.cs',
    'Lucca.Core.IntegrationTests/Api/FooTest.cs',
    'src/test/java/com/acme/UserServiceTest.java',
    'src/main/java/com/acme/UserIT.java',
    'app/src/androidTest/java/Foo.kt',
    'Tests/AppTests/AppTests.swift',
  ])('hides %s', (file) => {
    expect(hidden(file)).toBe(true);
  });

  it.each([
    'src/lib/format.js',
    'src/app/foo.component.ts',
    'docs/specs/review-filter.md',
    'docs/testing.md',
    'specs/feature-spec.md',
    'api/openapi-spec.yaml',
    'src/latest.json',
    'src/Contest.cs',
    'src/Lucca.Core/UserService.cs',
    'server/testRunner.js',
    'README.md',
  ])('keeps %s', (file) => {
    expect(hidden(file)).toBe(false);
  });
});
