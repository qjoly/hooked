# Prompts extension

The Prompts page: create, edit, reorder and delete reusable prompts (`{ name, text }`).

- **The library stays in `settings.json`** (`promptLibrary`), where it always was: the New session
  form (core) offers it whether this extension is on or not, and the desktop and Android apps edit
  it natively. Switching the extension off only removes the page.
- No server code and no API: the page writes through `updateSettings` (`POST /api/settings`),
  which validates and bounds the list (100 prompts, names of 80 characters, texts of 20 000).
