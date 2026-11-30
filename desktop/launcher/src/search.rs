//! The search fields' filter: what a row shows, against what the user typed.

/// Case-insensitive substring match of `query` (trimmed) in any of `fields`. An empty query
/// matches everything.
pub fn matches<'a>(query: &str, fields: impl IntoIterator<Item = &'a str>) -> bool {
    let q = query.trim().to_lowercase();
    q.is_empty() || fields.into_iter().any(|f| f.to_lowercase().contains(&q))
}

#[cfg(test)]
mod tests {
    use super::matches;

    #[test]
    fn an_empty_or_blank_query_matches_everything() {
        assert!(matches("", ["feat/x"]));
        assert!(matches("   ", ["feat/x"]));
        assert!(matches("", []));
    }

    #[test]
    fn matches_a_substring_of_any_field_whatever_the_case() {
        assert!(matches("SEARCH", ["feat/launcher-search", "Ada"]));
        assert!(matches("ada", ["feat/x", "Ada Lovelace"]));
        assert!(matches(" bar ", ["foo bar baz"]));
        assert!(!matches("nope", ["feat/x", "Ada"]));
        assert!(!matches("x", []));
    }
}
