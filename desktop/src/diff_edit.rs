//! A file of the Review lens edited right in its diff (rune-kit's `DiffState::start_edit`): the
//! line under the caret is a field and the diff follows each keystroke. What changed is written
//! to the file a moment after typing stops, through `/api/session/file-edit`, which replaces
//! lines only while they still hold what this edit last knew of them.

use std::time::Duration;

use rune::Tx;
use rune_kit::diff::{DiffEdit, DiffOptions, FileDiff, LineKind, LineRange, LineRef, Side};
use serde_json::json;

use crate::api;
use crate::app::Hooked;
use crate::fmt;

/// How long typing pauses before what changed is saved.
const SAVE_AFTER_MS: i64 = 600;

/// A file edited in place, and where its saves stand.
pub struct InPlace {
    pub session: String,
    /// The `(file, opIndex)` of its section: the file is the path written to.
    pub at: (String, String),
    /// What the file holds as far as the edit knows: the text it started from, then each save.
    pub saved: String,
    pub saving: bool,
    /// When a save is due (ms): a moment after the last change, or at once.
    pub due: Option<i64>,
    /// No longer edited (Done, or the caret went to another file): the text left to save.
    pub closed: Option<String>,
}

type Key = (String, (String, String));

impl InPlace {
    fn key(&self) -> Key {
        (self.session.clone(), self.at.clone())
    }
}

/// Lines `start..=end` (1-based) of a text, what they hold, and what replaces them: the
/// smallest such span between two texts, as `/api/session/file-edit` takes it.
#[derive(Debug, PartialEq)]
pub struct Span {
    pub start: usize,
    pub end: usize,
    pub expected: String,
    pub text: String,
}

/// What changed from `before` to `after`, compared line by line without the `\r` of CRLF.
/// `None` when nothing did. A span that would only insert, or only blank a line, takes in a
/// neighbour, since the server replaces lines that must still be there.
pub fn edit_span(before: &str, after: &str) -> Option<Span> {
    let lines = |t: &str| {
        t.split('\n')
            .map(|l| l.strip_suffix('\r').unwrap_or(l).to_owned())
            .collect::<Vec<_>>()
    };
    let (a, b) = (lines(before), lines(after));
    let mut head = 0;
    while head < a.len() && head < b.len() && a[head] == b[head] {
        head += 1;
    }
    if head == a.len() && head == b.len() {
        return None;
    }
    let mut tail = 0;
    while tail < a.len() - head
        && tail < b.len() - head
        && a[a.len() - 1 - tail] == b[b.len() - 1 - tail]
    {
        tail += 1;
    }
    let (mut from, mut to_a, mut to_b) = (head, a.len() - tail, b.len() - tail);
    if to_a == from || (to_b - from == 1 && b[from].is_empty()) {
        if from > 0 {
            from -= 1;
        } else if to_a < a.len() {
            to_a += 1;
            to_b += 1;
        }
        // Else the span is the whole file, emptied: nothing is left to take in.
    }
    Some(Span {
        start: from + 1,
        end: to_a,
        expected: a[from..to_a].join("\n"),
        text: b[from..to_b].join("\n"),
    })
}

/// The new-side lines a selection covers. Unified mode numbers a context line on both sides, so
/// one selected from its old number maps to its new one; a deleted line has none.
fn new_side_lines(f: &FileDiff, sel: LineRange) -> Option<(u32, u32)> {
    let to_new = |at: LineRef| {
        if at.side == Side::New {
            return Some(at.line);
        }
        f.hunks
            .iter()
            .flat_map(|h| h.lines.iter())
            .find(|l| l.number(Side::Old) == Some(at.line))
            .and_then(|l| l.number(Side::New))
    };
    let (a, b) = (to_new(sel.start)?, to_new(sel.end)?);
    Some((a.min(b), a.max(b)))
}

/// The server's 409: the lines no longer hold what the edit last knew of them.
fn is_conflict(err: &str) -> bool {
    err.contains("changed on disk")
}

/// A refused save as the flash says it.
fn save_error(err: &str) -> String {
    if is_conflict(err) {
        "✗ These lines changed on disk meanwhile: the diff now shows the file as it is".into()
    } else {
        format!("✗ Could not write the file: {err}")
    }
}

/// The first new line `f` changes: where the caret starts.
fn first_change(f: &FileDiff) -> Option<u32> {
    let h = f.hunks.first()?;
    let i = h.lines.iter().position(|l| l.kind != LineKind::Context)?;
    h.lines[i..]
        .iter()
        .chain(h.lines[..i].iter().rev())
        .find_map(|l| l.new)
}

impl Hooked {
    /// Edits file `file` of the diff in place, the caret on its first selected new line, else on
    /// the first line it changes.
    pub fn start_in_place(&mut self, file: usize) {
        if !self.can_edit_lines() {
            return;
        }
        let Some(session) = self.selected.clone() else {
            return;
        };
        self.close_in_place();
        let options = if self.review_compact {
            DiffOptions::new().context(0)
        } else {
            DiffOptions::new()
        };
        let ld = &mut self.lens_data;
        let (Some(f), Some(at)) = (ld.diff.files().get(file), ld.anchors.get(file).cloned()) else {
            return;
        };
        let line = ld
            .diff
            .selection()
            .filter(|sel| sel.file == file)
            .and_then(|sel| new_side_lines(f, sel))
            .map(|(a, _)| a)
            .or_else(|| first_change(f))
            .unwrap_or(1);
        if !ld.diff.start_edit(file, line, options) {
            self.flash("This file can't be edited here", true);
            return;
        }
        let saved = ld.diff.edit_text().unwrap_or_default();
        ld.in_place = Some(InPlace {
            session,
            at,
            saved,
            saving: false,
            due: None,
            closed: None,
        });
    }

    /// Done: editing stops, what is left is saved, then the diff is read again.
    pub fn close_in_place(&mut self) {
        let ld = &mut self.lens_data;
        let text = ld.diff.edit_text();
        ld.diff.stop_edit();
        let Some(mut p) = ld.in_place.take() else {
            return;
        };
        match text {
            Some(t) if t != p.saved => {
                p.closed = Some(t);
                p.due = Some(0);
                ld.in_place_closing.push(p);
                self.poll_in_place(fmt::now_ms());
            }
            _ if ld.in_place_closing.is_empty() => self.reload_review(),
            _ => {}
        }
    }

    pub fn on_diff_edit(&mut self, file: usize, ev: DiffEdit, tx: &mut Tx) {
        match ev {
            DiffEdit::Started => {
                let (Some(session), Some(at)) = (
                    self.selected.clone(),
                    self.lens_data.anchors.get(file).cloned(),
                ) else {
                    return;
                };
                let saved = self.lens_data.diff.edit_text().unwrap_or_default();
                self.lens_data.in_place = Some(InPlace {
                    session,
                    at,
                    saved,
                    saving: false,
                    due: None,
                    closed: None,
                });
            }
            DiffEdit::Changed => {
                if let Some(p) = self.lens_data.in_place.as_mut() {
                    p.due = Some(fmt::now_ms() + SAVE_AFTER_MS);
                }
                tx.wake_after(Duration::from_millis(SAVE_AFTER_MS as u64 + 20));
            }
            // The caret went to another file: this one's text is saved on its own.
            DiffEdit::Left => {
                let ld = &mut self.lens_data;
                if let (Some(mut p), Some(t)) = (ld.in_place.take(), ld.diff.edit_text())
                    && t != p.saved
                {
                    p.closed = Some(t);
                    p.due = Some(0);
                    ld.in_place_closing.push(p);
                    self.poll_in_place(fmt::now_ms());
                }
            }
            DiffEdit::Escape => self.close_in_place(),
            _ => {}
        }
    }

    /// Saves whatever is due: the file being edited a moment after typing stops, and the files
    /// left with something unsaved. Leaving the session stops editing.
    pub fn poll_in_place(&mut self, now: i64) {
        if self
            .lens_data
            .in_place
            .as_ref()
            .is_some_and(|p| self.selected.as_deref() != Some(p.session.as_str()))
        {
            self.close_in_place();
        }
        let ld = &self.lens_data;
        let due = |p: &InPlace| !p.saving && p.due.is_some_and(|d| d <= now);
        let keys: Vec<Key> = ld
            .in_place
            .iter()
            .chain(&ld.in_place_closing)
            .filter(|p| due(p))
            .map(InPlace::key)
            .collect();
        for key in keys {
            self.save_in_place(key);
        }
    }

    fn in_place_entry(&mut self, key: &Key) -> Option<&mut InPlace> {
        let ld = &mut self.lens_data;
        ld.in_place
            .iter_mut()
            .chain(ld.in_place_closing.iter_mut())
            .find(|p| p.key() == *key)
    }

    /// A closed file is saved: it leaves the list, and the diff is read again once none is left
    /// and none is edited.
    fn drop_closed(&mut self, key: &Key) {
        let ld = &mut self.lens_data;
        ld.in_place_closing.retain(|p| p.key() != *key);
        if ld.in_place_closing.is_empty() && ld.in_place.is_none() {
            self.reload_review();
        }
    }

    fn save_in_place(&mut self, key: Key) {
        let editing = self
            .lens_data
            .diff
            .editing()
            .and_then(|i| self.lens_data.anchors.get(i))
            .cloned();
        let live = self.lens_data.diff.edit_text();
        let Some(p) = self.in_place_entry(&key) else {
            return;
        };
        p.due = None;
        let text = match &p.closed {
            Some(t) => t.clone(),
            None if editing.as_ref() == Some(&p.at) => live.unwrap_or_default(),
            None => return,
        };
        let Some(span) = edit_span(&p.saved, &text) else {
            if p.closed.is_some() {
                self.drop_closed(&key);
            }
            return;
        };
        p.saving = true;
        let body = json!({
            "id": p.session,
            "file": p.at.0,
            "start": span.start,
            "end": span.end,
            "expected": span.expected,
            "text": span.text,
        });
        self.spawn(
            move || api::post("/api/session/file-edit", body),
            move |s, r, tx| {
                let Some(p) = s.in_place_entry(&key) else {
                    return;
                };
                p.saving = false;
                match r {
                    Ok(_) => {
                        p.saved = text;
                        match &p.closed {
                            Some(t) if *t == p.saved => s.drop_closed(&key),
                            // Typed on during the save: the rest goes next.
                            _ => {
                                p.due = Some(0);
                                tx.wake_after(Duration::from_millis(20));
                            }
                        }
                    }
                    Err(e) => {
                        let closed = p.closed.is_some();
                        s.flash(save_error(&e), true);
                        // The file moved on under the edit: show it as it is now.
                        if is_conflict(&e) || closed {
                            if !closed {
                                s.lens_data.diff.stop_edit();
                                s.lens_data.in_place = None;
                            }
                            s.lens_data.in_place_closing.retain(|p| p.key() != key);
                            s.reload_review();
                        }
                    }
                }
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn span(before: &str, after: &str) -> Option<(usize, usize, String, String)> {
        edit_span(before, after).map(|s| (s.start, s.end, s.expected, s.text))
    }

    #[test]
    fn the_span_is_the_lines_that_changed() {
        assert_eq!(span("a\nb\n", "a\nb\n"), None);
        assert_eq!(span("a\r\nb\r\n", "a\nb\n"), None);
        assert_eq!(
            span("a\nb\nc\n", "a\nB\nc\n"),
            Some((2, 2, "b".into(), "B".into()))
        );
        assert_eq!(
            span("a\nb\nc\n", "a\nb1\nb2\nc\n"),
            Some((2, 2, "b".into(), "b1\nb2".into()))
        );
    }

    #[test]
    fn an_insertion_or_a_blanked_line_takes_in_a_neighbour() {
        // A line added after `a`: the span replaces `a` with itself and the new line.
        assert_eq!(
            span("a\nc\n", "a\nb\nc\n"),
            Some((1, 1, "a".into(), "a\nb".into()))
        );
        // At the very top, the line below is taken instead.
        assert_eq!(
            span("b\n", "a\nb\n"),
            Some((1, 1, "b".into(), "a\nb".into()))
        );
        // A deleted line is replaced by nothing.
        assert_eq!(
            span("a\nb\nc\n", "a\nc\n"),
            Some((2, 2, "b".into(), String::new()))
        );
        // An emptied line is not a deletion: the line above goes with it.
        assert_eq!(
            span("a\nb\nc\n", "a\n\nc\n"),
            Some((1, 2, "a\nb".into(), "a\n".into()))
        );
    }

    #[test]
    fn applying_the_span_rebuilds_the_new_text() {
        let cases = [
            ("one\ntwo\nthree\n", "one\n2\nthree\nfour\n"),
            ("x\r\ny\r\n", "x\r\nnew\r\ny\r\n"),
            ("only", "only one"),
            ("a\nb\n", "b\n"),
            ("", "first\n"),
            ("a", ""),
        ];
        for (before, after) in cases {
            let s = edit_span(before, after).unwrap();
            let mut lines: Vec<String> = before
                .split('\n')
                .map(|l| l.trim_end_matches('\r').to_owned())
                .collect();
            // An empty text deletes the lines, as the server reads it.
            let repl: Vec<String> = if s.text.is_empty() {
                Vec::new()
            } else {
                s.text.split('\n').map(str::to_owned).collect()
            };
            lines.splice(s.start - 1..s.end, repl);
            assert_eq!(
                lines.join("\n"),
                after.replace('\r', ""),
                "{before:?} -> {after:?}"
            );
        }
    }

    #[test]
    fn a_selection_maps_to_the_new_side() {
        // one · −two +2 · three · +four
        let f = FileDiff::from_texts("a.txt", "one\ntwo\nthree\n", "one\n2\nthree\nfour\n");
        let sel = |start, end| LineRange {
            file: 0,
            start,
            end,
        };
        let (new, old) = (
            |n| LineRef::new(Side::New, n),
            |n| LineRef::new(Side::Old, n),
        );
        assert_eq!(new_side_lines(&f, sel(new(4), new(2))), Some((2, 4)));
        // a context line picked by its old number, as unified mode may give it
        assert_eq!(new_side_lines(&f, sel(old(3), new(2))), Some((2, 3)));
        // a deleted line has no new number
        assert_eq!(new_side_lines(&f, sel(old(2), old(2))), None);
    }

    #[test]
    fn a_conflict_says_the_diff_now_shows_the_disk() {
        assert!(
            save_error("these lines changed on disk since the diff was read")
                .contains("now shows the file")
        );
        assert_eq!(
            save_error("binary file"),
            "✗ Could not write the file: binary file"
        );
    }

    #[test]
    fn the_caret_starts_on_the_first_new_line_a_file_changes() {
        let f = FileDiff::from_texts("a", "1\n2\n3\n4\n", "1\n2\nthree\n4\n");
        assert_eq!(first_change(&f), Some(3));
        // A deletion has no new line of its own: the one after it.
        let f = FileDiff::from_texts("a", "1\n2\n3\n", "1\n3\n");
        assert_eq!(first_change(&f), Some(2));
    }
}
