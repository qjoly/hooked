# Hide tests extension

A **Hide tests** button in the Review lens's toolbar: switched on, test files, fixtures and
snapshots leave the diff, so the review walks the code first. The button shows how many files of
the diff it matches, and only appears when the diff has some.

- **Declarative only.** The extension is its manifest: one `contributes.reviewFilter` entry whose
  `match` lists the patterns (docs/extensions.md). The desktop app, native and its web build,
  draws the button and does the hiding (`desktop/src/review_filter.rs`). Android does not read
  `reviewFilter`.
- **The patterns run in Rust's `regex-lite`.** Lookaround and backreferences are refused when the
  extension loads. `desktop/src/review_filter.rs` runs these very patterns on the near misses
  along with the matches; widen a pattern there first (`cargo test review_filter` in `desktop/`).
- **What counts as a test**, on the path inside the project: folders `test(s)`, `Test(s)`,
  `__tests__`, `__mocks__`, `__snapshots__`, `testdata`, `e2e`, `cypress`, `<x>Test` (`androidTest`);
  .NET test projects (`Foo.Tests`, `Foo.UnitTests`, `Foo.IntegrationTests`…); `*.test.*` / `*.spec.*`
  JS and TS files and their snapshots; `*_test.*` (Go, Python, Elixir…); `*_spec.rb`; pytest's
  `test_*.py` and `conftest.py`; `FooTest(s)` / `FooIT` classes (C#, Java, Kotlin, PHP, Swift…).
- **"spec" alone is not a test.** A spec document (`docs/specs/…`, `feature-spec.md`,
  `openapi-spec.yaml`) stays in the review: only `.spec.<js|ts>` and `_spec.rb` files are hidden.
  Patterns match the path relative to the project, so a project under a `tests/` folder keeps its
  files.
- **Hiding is a view.** The files rail, the reviewed count and the navigation (j/k, [ ]) cover the
  files shown. "Review with Claude" still covers the whole diff. A comment on a hidden file waits
  in the comments panel, and jumping to it switches the filter off.
- **On or off for every session**, kept in the app's preferences (`reviewHidden`). A switch reads
  nothing: the app keeps the diff as last read and filters it again, so it is instant however
  large the diff.
