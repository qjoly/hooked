//! The web build has no Luau (its C++ needs the WASI SDK there): a panel Claude shows is not
//! drawn, and the `panels` extension's tool has nothing to answer to.

use serde_json::Value;

use crate::app::Hooked;

pub enum PanelWin {}

impl Hooked {
    pub fn show_panel(&mut self, _panel: Value) {}

    pub fn closed_panel(&mut self, _panel: &Value) {}

    pub fn poll_panel(&mut self, _clock: f64, _tx: &mut rune::Tx) -> bool {
        false
    }
}
