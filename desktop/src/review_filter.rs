//! Review filters (`contributes.reviewFilter`, docs/extensions.md): toggles that extensions add to
//! the Review lens. A filter switched on takes the files whose path matches one of its patterns
//! out of the diff. Hide tests is one.

use std::collections::BTreeSet;

use regex_lite::Regex;
use serde_json::Value;

use crate::extensions::ExtInfo;
use crate::lenses::Sections;

#[derive(Debug, Clone)]
pub struct ReviewFilter {
    /// `<extension>:<filter>`: names its on/off state, which holds across sessions.
    pub key: String,
    pub label: String,
    pub title: String,
    patterns: Vec<Regex>,
}

impl ReviewFilter {
    /// The filters of the active extensions. One with a pattern this app cannot compile is left
    /// out whole: half of it would hide less than its button says.
    pub fn of(list: &[ExtInfo]) -> Vec<ReviewFilter> {
        list.iter()
            .filter(|e| e.active)
            .flat_map(|e| e.review_filter.iter().filter_map(|f| Self::parse(&e.id, f)))
            .collect()
    }

    fn parse(ext: &str, f: &Value) -> Option<ReviewFilter> {
        let id = f["id"].as_str()?;
        let sources: Vec<&str> = match &f["match"] {
            Value::String(p) => vec![p.as_str()],
            Value::Array(a) => a.iter().map(Value::as_str).collect::<Option<_>>()?,
            _ => return None,
        };
        let patterns = match sources.iter().map(|p| Regex::new(p)).collect() {
            Ok(patterns) => patterns,
            Err(e) => {
                eprintln!("[hooked] review filter {ext}:{id} left out: {e}");
                return None;
            }
        };
        Some(ReviewFilter {
            key: format!("{ext}:{id}"),
            label: f["label"].as_str().unwrap_or(id).to_string(),
            title: f["title"].as_str().unwrap_or_default().to_string(),
            patterns,
        })
    }

    /// A file inside the project is matched on its path from there, so a project that lives
    /// under a `tests/` folder does not have every file hidden. A file outside it is matched on
    /// its full path.
    pub fn hides(&self, file: &str, project: Option<&str>) -> bool {
        let rel = project
            .map(|p| p.trim_end_matches('/'))
            .filter(|p| !p.is_empty())
            .and_then(|p| file.strip_prefix(p)?.strip_prefix('/'))
            .unwrap_or(file);
        self.patterns.iter().any(|re| re.is_match(rel))
    }
}

/// A filter with something to hide in the diff on screen: what its button shows.
#[derive(Debug, Clone, PartialEq)]
pub struct FilterHit {
    pub key: String,
    pub label: String,
    pub title: String,
    /// The files of the whole diff it matches, hidden or not.
    pub files: usize,
}

/// Takes the files of the filters switched on (`on`) out of `sections`. → the filters that match
/// a file of the whole diff, switched on or not, so a button stays to bring the files back; and
/// the files taken out, each once.
pub fn apply(
    sections: &mut Sections,
    filters: &[ReviewFilter],
    on: &BTreeSet<String>,
    project: Option<&str>,
) -> (Vec<FilterHit>, Vec<String>) {
    let files = sections.changed_files();
    let hits = filters
        .iter()
        .filter_map(|f| {
            let n = files.iter().filter(|x| f.hides(x, project)).count();
            (n > 0).then(|| FilterHit {
                key: f.key.clone(),
                label: f.label.clone(),
                title: f.title.clone(),
                files: n,
            })
        })
        .collect();
    let hiding: Vec<&ReviewFilter> = filters.iter().filter(|f| on.contains(&f.key)).collect();
    let hidden = if hiding.is_empty() {
        Vec::new()
    } else {
        sections.take_out(|file| hiding.iter().any(|f| f.hides(file, project)))
    };
    (hits, hidden)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The bundled Hide tests, as the service lists it: its patterns are pinned here, under the
    /// engine that runs them.
    fn hide_tests() -> ReviewFilter {
        let manifest: Value =
            serde_json::from_str(include_str!("../../extensions/hide-tests/extension.json"))
                .unwrap();
        let ext = ExtInfo {
            id: "hide-tests".into(),
            active: true,
            review_filter: manifest["contributes"]["reviewFilter"]
                .as_array()
                .unwrap()
                .clone(),
            ..Default::default()
        };
        let mut filters = ReviewFilter::of(&[ext]);
        assert_eq!(filters.len(), 1, "every pattern of Hide tests compiles");
        filters.remove(0)
    }

    // A false positive hides code under review, so the near misses (specs, docs, "latest",
    // "contest") are pinned as much as the test files.
    #[test]
    fn hide_tests_hides_test_files_fixtures_and_snapshots() {
        let f = hide_tests();
        assert_eq!(f.key, "hide-tests:tests");
        for file in [
            "test/agentState.test.mjs",
            "test/fixtures/projects/a.jsonl",
            "extensions/cron/test/cron.test.mjs",
            "src/app/foo.component.spec.ts",
            "src/lib/format.test.js",
            "src/__tests__/Button.jsx",
            "src/__snapshots__/Button.test.tsx.snap",
            "src/__mocks__/api.js",
            "e2e/login.e2e.ts",
            "pkg/server/handler_test.go",
            "pkg/server/testdata/golden.json",
            "tests/test_api.py",
            "app/test_models.py",
            "conftest.py",
            "spec/models/user_spec.rb",
            "Lucca.Core.Tests/UserServiceTests.cs",
            "src/Lucca.Core.UnitTests/Foo.cs",
            "Lucca.Core.IntegrationTests/Api/FooTest.cs",
            "src/test/java/com/acme/UserServiceTest.java",
            "src/main/java/com/acme/UserIT.java",
            "app/src/androidTest/java/Foo.kt",
            "Tests/AppTests/AppTests.swift",
        ] {
            assert!(
                f.hides(&format!("/repo/{file}"), Some("/repo")),
                "hides {file}"
            );
        }
    }

    #[test]
    fn hide_tests_keeps_the_code_and_the_near_misses() {
        let f = hide_tests();
        for file in [
            "src/lib/format.js",
            "src/app/foo.component.ts",
            "docs/specs/review-filter.md",
            "docs/testing.md",
            "specs/feature-spec.md",
            "api/openapi-spec.yaml",
            "src/latest.json",
            "src/Contest.cs",
            "src/Lucca.Core/UserService.cs",
            "server/testRunner.js",
            "README.md",
        ] {
            assert!(
                !f.hides(&format!("/repo/{file}"), Some("/repo")),
                "keeps {file}"
            );
        }
    }

    #[test]
    fn a_path_is_matched_from_the_project_when_inside_it() {
        let f = hide_tests();
        // The project itself lives under a `tests/` folder.
        assert!(!f.hides(
            "/home/me/tests/app/src/main.rs",
            Some("/home/me/tests/app/")
        ));
        // Outside the project, the full path is all there is.
        assert!(f.hides("/home/me/tests/app/src/main.rs", Some("/elsewhere")));
        // A path already relative (some scopes list them so) is matched as is.
        assert!(f.hides("test/a.mjs", Some("/repo")));
    }

    fn ext(id: &str, active: bool, filters: Value) -> ExtInfo {
        ExtInfo {
            id: id.into(),
            active,
            review_filter: filters.as_array().unwrap().clone(),
            ..Default::default()
        }
    }

    #[test]
    fn only_active_extensions_and_compilable_filters_count() {
        let list = [
            ext(
                "a",
                true,
                json!([{ "id": "one", "label": "One", "match": "\\.md$" }]),
            ),
            ext(
                "b",
                false,
                json!([{ "id": "off", "label": "Off", "match": ["x"] }]),
            ),
            // Lookahead is JavaScript's, not this app's engine: the whole filter is left out.
            ext(
                "c",
                true,
                json!([{ "id": "ahead", "label": "Ahead", "match": ["a", "x(?=y)"] }]),
            ),
        ];
        let keys: Vec<String> = ReviewFilter::of(&list).into_iter().map(|f| f.key).collect();
        assert_eq!(keys, ["a:one"]);
    }

    fn sections(files: &[&str]) -> Sections {
        let mut s = Sections::default();
        for f in files {
            s.files.push(rune_kit::diff::FileDiff::from_texts(
                f.to_string(),
                "",
                "x\n",
            ));
            s.anchors.push((format!("/repo/{f}"), "full:0".into()));
            s.fps.push(String::new());
            s.badges.push("");
        }
        s
    }

    #[test]
    fn a_filter_switched_on_takes_its_files_out_and_keeps_its_button() {
        let filters = [hide_tests()];
        let mut on = BTreeSet::new();

        let mut s = sections(&["src/a.rs", "src/a_test.go", "src/b.rs"]);
        let (hits, hidden) = apply(&mut s, &filters, &on, Some("/repo"));
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].files, 1);
        assert!(hidden.is_empty());
        assert_eq!(s.files.len(), 3);

        on.insert("hide-tests:tests".to_string());
        let mut s = sections(&["src/a.rs", "src/a_test.go", "src/b.rs"]);
        s.repos = vec!["api".into(), "api".into(), "web".into()];
        let (hits, hidden) = apply(&mut s, &filters, &on, Some("/repo"));
        assert_eq!(hits[0].files, 1, "the button still counts what it hides");
        assert_eq!(hidden, ["/repo/src/a_test.go"]);
        let shown: Vec<&str> = s.files.iter().map(|f| f.path()).collect();
        assert_eq!(shown, ["src/a.rs", "src/b.rs"]);
        assert_eq!(s.anchors.len(), 2);
        assert_eq!(s.fps.len(), 2);
        assert_eq!(s.badges.len(), 2);
        assert_eq!(s.repos, ["api", "web"]);
    }

    #[test]
    fn nothing_to_hide_means_no_button() {
        let mut s = sections(&["src/a.rs"]);
        let (hits, hidden) = apply(&mut s, &[hide_tests()], &BTreeSet::new(), Some("/repo"));
        assert!(hits.is_empty());
        assert!(hidden.is_empty());
    }
}
