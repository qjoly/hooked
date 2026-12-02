//! Commenting on a passage of an agent's reply, as the web's `SelectionComment`: selecting text
//! inside a reply floats a "Comment" button over it, which puts the passage in the composer as
//! a Markdown quote for the comment to be typed under. Nothing is sent until the reply is, so
//! several comments can pile up in one message.
use rune::{SelectionChange, TextEdit, TextSelection, Tx};

use crate::app::Hooked;

/// A passage as a Markdown blockquote. An empty line of the passage stays inside the quote: a
/// bare one would end it and leave the rest of the passage outside.
pub fn quote_lines(quote: &str) -> String {
    let lines: Vec<String> = quote
        .trim()
        .lines()
        .map(|l| {
            if l.trim().is_empty() {
                ">".to_string()
            } else {
                format!("> {l}")
            }
        })
        .collect();
    lines.join("\n")
}

/// A quoted passage and the comment on it. The empty line between them matters: Markdown would
/// otherwise read the comment as a lazy continuation of the quote.
pub fn quote_comment(quote: &str, comment: &str) -> String {
    format!("{}\n\n{}", quote_lines(quote), comment.trim())
}

/// The composer's draft with `quote` added at its end, ready for the comment to be typed below
/// it. What was already typed is kept, an empty line apart.
pub fn draft_with_quote(draft: &str, quote: &str) -> String {
    let draft = draft.trim_end();
    let lead = if draft.is_empty() {
        String::new()
    } else {
        format!("{draft}\n\n")
    };
    format!("{lead}{}\n\n", quote_lines(quote))
}

/// The index of the message every one of `paths` (the selected texts) sits in, `None` when they
/// span several messages or sit in none. A bubble is a `memo` keyed `msg-<session>-<index>`,
/// and a memo's id is the segment its texts' paths carry.
pub fn message_of<'a>(session: &str, paths: impl IntoIterator<Item = &'a str>) -> Option<usize> {
    let prefix = format!("msg-{session}-");
    let mut found = None;
    for path in paths {
        let i = path
            .split('/')
            .find_map(|seg| seg.strip_prefix(&prefix)?.parse::<usize>().ok())?;
        if found.is_some_and(|f| f != i) {
            return None;
        }
        found = Some(i);
    }
    found
}

impl Hooked {
    /// The passage `sel` covers when all of it sits in one reply of the agent.
    fn reply_passage(&self, sel: &TextSelection) -> Option<String> {
        let d = self.detail.as_ref()?;
        let paths = sel
            .texts()
            .iter()
            .filter(|t| t.is_selected())
            .map(|t| t.path());
        let m = d.messages.get(message_of(&d.session.id, paths)?)?;
        let text = sel.text().trim();
        (m.role == "assistant" && !text.is_empty()).then(|| text.to_string())
    }

    /// The selection inside the conversation changed. The button waits for the press to
    /// release: a drag would otherwise move it on every frame.
    pub fn reply_selection_changed(&mut self, change: &SelectionChange, tx: &mut Tx) {
        let want = if change.dragging() {
            None
        } else {
            change.selection().and_then(|sel| self.reply_passage(sel))
        };
        if want == self.reply_quote {
            tx.live_only();
        } else {
            self.reply_quote = want;
        }
    }

    /// Quote the selected passage in the composer and hand it the keyboard.
    pub fn comment_on_reply(&mut self, tx: &mut Tx) {
        let Some(quote) = self.reply_quote.take() else {
            return;
        };
        self.composer = TextEdit::new(draft_with_quote(&self.composer.text, &quote));
        self.composer.focused = true;
        tx.clear_text_selection();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_passage_is_quoted_line_by_line() {
        assert_eq!(quote_lines("use a cache"), "> use a cache");
        assert_eq!(quote_lines("  first\nsecond \n"), "> first\n> second");
    }

    #[test]
    fn an_empty_line_of_the_passage_stays_inside_the_quote() {
        assert_eq!(quote_lines("first\n\nsecond"), "> first\n>\n> second");
    }

    #[test]
    fn an_empty_line_separates_the_quote_from_its_comment() {
        assert_eq!(
            quote_comment("use a cache", " why not a queue?\n"),
            "> use a cache\n\nwhy not a queue?"
        );
    }

    #[test]
    fn a_quote_starts_an_empty_draft() {
        assert_eq!(draft_with_quote("", "a\nb"), "> a\n> b\n\n");
    }

    #[test]
    fn a_quote_is_added_after_what_was_typed() {
        assert_eq!(
            draft_with_quote("> first\n\nno\n", "second"),
            "> first\n\nno\n\n> second\n\n"
        );
    }

    #[test]
    fn a_selection_inside_one_message_names_it() {
        let paths = ["chat/msg-abc-12/md-12-0/p.0", "chat/msg-abc-12/md-12-0/p.1"];
        assert_eq!(message_of("abc", paths), Some(12));
    }

    #[test]
    fn a_session_id_with_dashes_is_not_mistaken_for_the_index() {
        assert_eq!(message_of("a-1", ["chat/msg-a-1-3/md"]), Some(3));
        assert_eq!(message_of("a", ["chat/msg-a-1-3/md"]), None);
    }

    #[test]
    fn a_selection_across_two_messages_names_none() {
        let paths = ["chat/msg-abc-1/md", "chat/msg-abc-2/md"];
        assert_eq!(message_of("abc", paths), None);
    }

    #[test]
    fn a_selection_outside_the_messages_names_none() {
        assert_eq!(message_of("abc", ["chat/streaming/md"]), None);
        assert_eq!(message_of("abc", []), None);
    }
    /// The conversation's arrangement: bubbles in `memo`s, inside the element that hears.
    mod headless {
        use super::super::message_of;
        use rune::{Cx, El, Env, Runtime, col, memo, text};

        #[derive(Default)]
        struct App {
            heard: Vec<Option<usize>>,
        }

        fn view(_: &App, _: &mut Cx<App>) -> El {
            let bubble = |i: usize| {
                memo(format!("msg-abc-{i}"), 0u64, move || {
                    col().child(
                        col()
                            .key(format!("md-{i}-0"))
                            .child(text(format!("reply number {i}")).selectable(true)),
                    )
                })
            };
            col()
                .key("chat")
                .w_full()
                .h_full()
                .gap(20.0)
                .on_selection_change(|s: &mut App, change, _| {
                    if change.dragging() {
                        return;
                    }
                    let at = change.selection().and_then(|sel| {
                        let texts = sel.texts().iter().filter(|t| t.is_selected());
                        message_of("abc", texts.map(|t| t.path()))
                    });
                    s.heard.push(at);
                })
                .child(bubble(3))
                .child(bubble(4))
        }

        #[test]
        fn a_word_selected_in_a_bubble_names_its_message() {
            let mut rt = Runtime::new(App::default(), view, (600.0, 400.0), Env::new(true, 2.0));
            for _ in 0..5 {
                rt.frame(1.0 / 60.0);
            }
            let e = rt
                .elements()
                .into_iter()
                .find(|e| e.path.contains("msg-abc-4") && e.path.contains("md-4-0") && !e.exiting)
                .expect("the second bubble");
            let (x, y) = (e.rect[0] + 4.0, e.rect[1] + e.rect[3] / 2.0);
            rt.pointer_move(x, y);
            rt.frame(1.0 / 60.0);
            for _ in 0..2 {
                rt.pointer_down(x, y);
                rt.pointer_up(x, y);
                rt.frame(1.0 / 60.0);
            }
            rt.frame(1.0 / 60.0);
            assert_eq!(rt.state.heard.last(), Some(&Some(4)));
        }
    }
}
