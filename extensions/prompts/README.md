# Prompts extension

The Prompts page: create, edit, reorder and delete reusable prompts (`{ name, text }`).

- **The library stays in `settings.json`** (`promptLibrary`), where it always was: the New session
  form (core) offers it, and the desktop and Android apps edit it natively. Switching the extension
  off removes the page and takes the key out of the settings, so the New session form offers no
  prompt until it is on again (the library itself is kept).
- No server code and no API: the page writes through `updateSettings` (`POST /api/settings`),
  which validates and bounds the list (100 prompts, names of 80 characters, texts of 20 000).
- **Settings keys** (`promptLibrary`) are declared in this folder's `settings.json`, with their defaults and
  validation: hooked's settings carry them only while the extension is on. Switched off, they leave
  `GET /api/settings`, a write ignores them, and `settings.json` keeps their values for when it is
  switched on again.
