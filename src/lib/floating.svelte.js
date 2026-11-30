// Floating windows open above every page, so they survive moving between sessions.
export const floating = $state({
  run: null,   // GitHub Actions run URL
  ext: null,   // { id, props }: the window of an extension (contributes.window)
});
