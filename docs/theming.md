# Theming

Settings → Theme has three per-browser axes: light/dark (`data-theme`), palette (`data-scheme`) and
corners (`data-corners`). Each one only sets CSS variables declared in `src/app.css`.

## Custom CSS

`~/.claude/hooked/theme.css` (`$HOOKED_DATA_DIR/theme.css`) loads after hooked's styles, in every
browser, and reloads live when saved.

```css
:root {
  --density: .85;      /* scales every padding, margin and gap */
  --roundness: 1.5;    /* scales every radius, 0 = square */
  --radius-max: 6px;   /* caps every radius */
}
:root[data-scheme="gruvbox"] { --accent: #d65d0e; }  /* one palette only */
```

Palettes and dark mode use more specific selectors (`:root[data-scheme=…]`), so a plain `:root`
rule loses to them: add `!important`, or target the palette. The knobs only work on `:root`.

## Tokens

- Colours: top of `src/app.css` (`--accent`, `--bg`, `--working`, `--shell-*`, `--code-*`…).
- Type: `--font`, `--font-display`, `--mono`, `--t-micro` … `--t-display`.
- Shape and spacing: `--radius-N`, `--radius-pill`, `--radius-round` and `--space-N`, named after
  their px value at the defaults. `test/themeTokens.test.mjs` fails on a literal radius or spacing.
