import { readUserTheme, USER_THEME_FILE } from '#lib/server/core.js';

// The user's stylesheet (app.html links it last). Empty when the file is absent, so no 404 in the console.
export function GET({ request }) {
  const theme = readUserTheme();
  const headers = {
    'Content-Type': 'text/css; charset=utf-8',
    'Cache-Control': 'no-cache',
    'X-Theme-File': encodeURIComponent(USER_THEME_FILE),
    'X-Theme-Exists': theme ? '1' : '0',
  };
  if (theme) headers.ETag = theme.etag;
  if (theme && request.headers.get('if-none-match') === theme.etag) return new Response(null, { status: 304, headers });
  return new Response(theme ? theme.css : '', { headers });
}
