# Hide tests extension

A **Hide tests** button in the file list of the Review lens. Switched on, test files, fixtures and
snapshots leave the file list, so the review walks the code first. The button shows how many files
it hides, and only appears when the diff on screen has some.

- **Declarative only.** The extension is its manifest: one `contributes.reviewFilter` entry whose
  `match` lists the patterns (docs/extensions.md). The core draws the button and does the hiding
  (`src/lib/reviewFilters.js`, `Review.svelte`).
- **What counts as a test**, on the path inside the project: folders `test(s)`, `Test(s)`,
  `__tests__`, `__mocks__`, `__snapshots__`, `testdata`, `e2e`, `cypress`, `<x>Test` (`androidTest`);
  .NET test projects (`Foo.Tests`, `Foo.UnitTests`, `Foo.IntegrationTests`…); `*.test.*` / `*.spec.*`
  JS and TS files and their snapshots; `*_test.*` (Go, Python, Elixir…); `*_spec.rb`; pytest's
  `test_*.py` and `conftest.py`; `FooTest(s)` / `FooIT` classes (C#, Java, Kotlin, PHP, Swift…).
- **"spec" alone is not a test.** A spec document (`docs/specs/…`, `feature-spec.md`,
  `openapi-spec.yaml`) stays in the review: only `.spec.<js|ts>` and `_spec.rb` files are hidden.
  `test/hideTests.test.mjs` pins the near misses along with the matches; widen a pattern there first.
- **Hiding is a view.** The reviewed count, the navigation (J/K) and "This review" cover the files
  shown; the comment threads, the batch sent and "Review with Claude" still cover the whole diff.
  Jumping to a thread on a hidden file shows the tests again.
- The on/off state is per browser (`ui.reviewHidden`) and holds across sessions. Web only: the
  desktop and Android apps draw their review natively and do not read `reviewFilter` yet.
