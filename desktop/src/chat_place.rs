//! Where each session's conversation was left, so opening it again (another session and back, a
//! restart of the app) lands on the message being read instead of the end. Places are kept in the
//! prefs, which only reach a file natively: on the web they last as long as the page.
//!
//! A place is the message at the top of the view and where its top sat, not a scroll offset: an
//! offset would not survive what changes between two visits (new messages, the window of messages
//! drawn, the pane's width). A conversation left at its end has no place: it opens at the end, as
//! the transcript's `stick_bottom` viewport does on its own.

use std::collections::{BTreeMap, HashMap};

use rune::Tx;
use serde::{Deserialize, Serialize};

use crate::api::Message;
use crate::app::{Hooked, Lens, Page};
use crate::fmt;

/// How many sessions keep their place: a profile should not pile up every conversation ever read.
pub const PLACES_MAX: usize = 200;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ChatPlace {
    /// The message at the top of the view, by index, and its timestamp, which tells it is still
    /// that message.
    pub msg: usize,
    pub ts: Option<String>,
    /// How far that message's top sat below the view's top, in points (negative: above it).
    pub at: f32,
    /// Write order: past [`PLACES_MAX`] the least recently written place is forgotten.
    pub seq: u64,
}

/// The first message still showing under the view's top `view_top`, among `rows` (top and bottom
/// edges by message index) from `first` on, and how far its top sits below the view's top. The
/// rows before `first` are no longer drawn: their edges are stale.
pub fn top_row(
    rows: &BTreeMap<usize, [f32; 2]>,
    first: usize,
    view_top: f32,
) -> Option<(usize, f32)> {
    rows.range(first..)
        .find(|(_, [_, bottom])| *bottom > view_top)
        .map(|(&i, [top, _])| (i, (top - view_top).round()))
}

/// The message `place` points at: the same index while it holds the same timestamp, else the
/// message that has it (`None`: gone).
pub fn find(place: &ChatPlace, messages: &[Message]) -> Option<usize> {
    let ts = place.ts.as_deref();
    if messages
        .get(place.msg)
        .is_some_and(|m| m.ts.as_deref() == ts)
    {
        return Some(place.msg);
    }
    let ts = ts?;
    messages.iter().position(|m| m.ts.as_deref() == Some(ts))
}

/// Records where `session` is read, `None` when at its end; false when that is already what is
/// recorded.
pub fn remember(
    places: &mut HashMap<String, ChatPlace>,
    session: &str,
    place: Option<ChatPlace>,
) -> bool {
    let Some(mut place) = place else {
        return places.remove(session).is_some();
    };
    let old = places.get(session);
    place.seq = old.map_or(0, |p| p.seq);
    if old == Some(&place) {
        return false;
    }
    place.seq = places.values().map(|p| p.seq).max().unwrap_or(0) + 1;
    places.insert(session.to_string(), place);
    while places.len() > PLACES_MAX {
        let Some(oldest) = places
            .iter()
            .min_by_key(|(_, p)| p.seq)
            .map(|(id, _)| id.clone())
        else {
            break;
        };
        places.remove(&oldest);
    }
    true
}

impl Hooked {
    /// Reported by each message of the conversation as it is laid out and scrolled. No view reads
    /// it: [`Hooked::stash_chat_place`] does, on the next poll.
    pub fn chat_row_moved(&mut self, msg: usize, r: [f32; 4], tx: &mut Tx) {
        self.chat_rows.insert(msg, [r[1], r[1] + r[3]]);
        tx.live_only();
    }

    /// Run on every poll, and before another session opens: remembers where the conversation on
    /// screen is read. `flush` writes it now rather than once a second at most (the window closes).
    pub fn stash_chat_place(&mut self, flush: bool) {
        if let Some((id, place)) = self.chat_place_now()
            && remember(&mut self.chat_places, &id, place)
        {
            self.chat_places_dirty = true;
        }
        let now = fmt::now_ms();
        if self.chat_places_dirty && (flush || now - self.chat_places_saved_at >= 1000) {
            self.chat_places_dirty = false;
            self.chat_places_saved_at = now;
            let all = self.chat_places.clone();
            self.save_pref("chatPlaces", &all);
        }
    }

    /// The session on screen and where its conversation is read; `None` while that is not known:
    /// another lens shows, its messages are not laid out yet, or it is not back where it was left.
    fn chat_place_now(&self) -> Option<(String, Option<ChatPlace>)> {
        if self.page != Page::Session || self.lens != Lens::Converse || self.chat_goto.is_some() {
            return None;
        }
        let id = self.selected.clone()?;
        let d = self.detail.as_ref().filter(|d| d.session.id == id)?;
        if !self.chat_edges.iter().all(|e| e.is_finite()) {
            return None;
        }
        if !self.chat_up {
            return Some((id, None));
        }
        let first = d.messages.len().saturating_sub(self.visible);
        let (msg, at) = top_row(&self.chat_rows, first, self.chat_view_top)?;
        let ts = d.messages.get(msg).and_then(|m| m.ts.clone());
        Some((
            id,
            Some(ChatPlace {
                msg,
                ts,
                at,
                seq: 0,
            }),
        ))
    }

    /// Once the conversation of the session being opened is in, scrolls it back to where it was
    /// left. Run when its detail lands, so the first frame draws it there, and on every poll for
    /// a lens that shows Converse only later.
    pub fn resolve_chat_goto(&mut self, tx: &mut Tx) -> bool {
        if self.chat_goto.is_none() || self.page != Page::Session || self.lens != Lens::Converse {
            return false;
        }
        let Some(d) = self
            .detail
            .as_ref()
            .filter(|d| self.selected.as_deref() == Some(d.session.id.as_str()))
        else {
            return false;
        };
        let place = self.chat_goto.take().unwrap_or_default();
        let Some(msg) = find(&place, &d.messages) else {
            return false;
        };
        // The message may sit above the window of messages drawn: draw down to it.
        self.visible = self.visible.max(d.messages.len() - msg);
        tx.scroll_key_to(format!("msg-{}-{msg}", d.session.id), place.at);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(ts: &str) -> Message {
        let mut m = Message::default();
        m.ts = Some(ts.to_string());
        m
    }

    fn place(msg: usize, ts: &str, at: f32) -> ChatPlace {
        ChatPlace {
            msg,
            ts: Some(ts.to_string()),
            at,
            seq: 0,
        }
    }

    #[test]
    fn the_top_row_is_the_first_still_showing_under_the_view_top() {
        let rows = BTreeMap::from([
            (3, [-900.0, -310.0]),
            (4, [-300.0, 120.0]),
            (5, [130.0, 400.0]),
        ]);
        // the view starts at y = 100: row 4 straddles it, its top 400 points above
        assert_eq!(top_row(&rows, 0, 100.0), Some((4, -400.0)));
        // rows before the drawn window are stale, whatever their edges say
        assert_eq!(top_row(&rows, 5, 100.0), Some((5, 30.0)));
        assert_eq!(top_row(&rows, 0, 500.0), None);
    }

    #[test]
    fn a_place_points_at_its_message_even_once_indexes_moved() {
        let messages = vec![message("t0"), message("t1"), message("t2")];
        assert_eq!(find(&place(1, "t1", 0.0), &messages), Some(1));
        // another index holds that timestamp now
        assert_eq!(find(&place(0, "t2", 0.0), &messages), Some(2));
        // the message is gone
        assert_eq!(find(&place(1, "t9", 0.0), &messages), None);
        assert_eq!(find(&place(7, "t9", 0.0), &messages), None);
    }

    #[test]
    fn a_conversation_is_remembered_until_it_is_left_at_its_end() {
        let mut places = HashMap::new();
        assert!(remember(&mut places, "s1", Some(place(4, "t4", -120.0))));
        // nothing moved: nothing to write
        assert!(!remember(&mut places, "s1", Some(place(4, "t4", -120.0))));
        assert!(remember(&mut places, "s1", Some(place(5, "t5", 0.0))));
        assert_eq!(places["s1"].msg, 5);
        // back at the end: it opens there on its own, nothing to keep
        assert!(remember(&mut places, "s1", None));
        assert!(places.is_empty());
        assert!(!remember(&mut places, "s1", None));
    }

    /// The conversation's arrangement: a `stick_bottom` viewport, messages in `memo`s named as
    /// the transcript names them, each reporting its edges as `chat_row_moved` does.
    mod headless {
        use std::collections::BTreeMap;

        use rune::{Cx, El, Env, Runtime, ScrollSpec, Tx, col, memo, text};

        use super::super::top_row;

        struct App {
            rows: BTreeMap<usize, [f32; 2]>,
            view_top: f32,
            /// Messages in the session; only the last 40 are drawn, as `WINDOW` does.
            n: usize,
        }

        impl Default for App {
            fn default() -> Self {
                App {
                    rows: BTreeMap::new(),
                    view_top: 0.0,
                    n: 40,
                }
            }
        }

        fn view(s: &App, _: &mut Cx<App>) -> El {
            let mut chat = col().key("chat").w_full().gap(8.0);
            for i in s.n.saturating_sub(40)..s.n {
                chat = chat.child(memo(format!("msg-s1-{i}"), 0u64, move || {
                    col()
                        .w_full()
                        .h(90.0 + (i % 4) as f32 * 40.0)
                        .child(text(format!("message {i}")))
                        .on_layout_tx(move |s: &mut App, r, tx: &mut Tx| {
                            s.rows.insert(i, [r[1], r[1] + r[3]]);
                            tx.live_only();
                        })
                }));
            }
            col().w_full().h_full().child(
                col()
                    .key("transcript")
                    .w_full()
                    .grow(1.0)
                    .min_h(0.0)
                    .scroll(ScrollSpec { stick_bottom: true })
                    .scroll_anchor()
                    .child(chat)
                    .on_layout_tx(|s: &mut App, r, tx: &mut Tx| {
                        s.view_top = r[1];
                        tx.live_only();
                    }),
            )
        }

        fn frames(rt: &mut Runtime<App>, n: usize) {
            for _ in 0..n {
                rt.frame(1.0 / 60.0);
            }
        }

        #[test]
        fn a_conversation_reopens_on_the_message_it_was_left_on() {
            let mut rt = Runtime::new(App::default(), view, (600.0, 400.0), Env::new(true, 2.0));
            frames(&mut rt, 10);
            // a new viewport opens at the end
            let (last, _) = top_row(&rt.state.rows, 0, rt.state.view_top).expect("laid out");
            assert!(last >= 36, "opened on message {last}");

            rt.wheel(300.0, 200.0, 2500.0);
            frames(&mut rt, 60);
            let left = top_row(&rt.state.rows, 0, rt.state.view_top).expect("laid out");
            assert!(left.0 < last && left.1 < 0.0, "left on {left:?}");

            // Opened again: a new viewport, sent back to that message before its first frame.
            let mut rt = Runtime::new(App::default(), view, (600.0, 400.0), Env::new(true, 2.0));
            let (msg, at) = left;
            rt.update(move |_, tx| tx.scroll_key_to(format!("msg-s1-{msg}"), at));
            frames(&mut rt, 10);
            assert_eq!(top_row(&rt.state.rows, 0, rt.state.view_top), Some(left));
        }

        #[test]
        fn new_messages_do_not_move_a_reader_scrolled_up() {
            let mut rt = Runtime::new(App::default(), view, (600.0, 400.0), Env::new(true, 2.0));
            frames(&mut rt, 10);
            rt.update(|_, tx| tx.scroll_to_instant("transcript", 0.0, 2000.0));
            frames(&mut rt, 60);
            let reading = top_row(&rt.state.rows, 0, rt.state.view_top).expect("laid out");
            // three turns land: the three oldest messages drawn leave the window above
            rt.update(|s, _| s.n += 3);
            frames(&mut rt, 30);
            let first = rt.state.n - 40;
            assert_eq!(
                top_row(&rt.state.rows, first, rt.state.view_top),
                Some(reading)
            );
        }
    }

    #[test]
    fn the_least_recently_read_places_are_forgotten_first() {
        let mut places = HashMap::new();
        remember(&mut places, "first", Some(place(1, "t1", 0.0)));
        for i in 0..PLACES_MAX {
            remember(
                &mut places,
                &format!("other-{i}"),
                Some(place(1, "t1", 0.0)),
            );
        }
        assert_eq!(places.len(), PLACES_MAX);
        assert!(!places.contains_key("first") && places.contains_key("other-0"));
    }
}
