// Navigation spaces shown next to the Deck in the top bar. The user picks which appear via
// settings.navTabs (a list of keys); `Deck` is always present and isn't in this list. Keys double as
// the `defaultPage` values (+ 'deck'). The core has one page; extensions bring their own
// (extension.json `page`), which the apps merge in at runtime.
export const NAV_KEYS = ['sessions'];
