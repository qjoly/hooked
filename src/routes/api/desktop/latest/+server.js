import { desktopLatest } from '#lib/server/core.js';
import { json } from '@sveltejs/kit';

// The desktop build this service holds for a platform, so a running desktop app can tell it is
// out of date: `{ available: false }` when there is none. The checksum is passed on only when its
// file is there.
export function GET({ url }) {
  const platform = url.searchParams.get('platform') || '';
  const latest = desktopLatest(platform);
  if (!latest) return json({ available: false }, { headers: { 'Cache-Control': 'no-cache' } });
  const q = `platform=${encodeURIComponent(platform)}`;
  return json(
    {
      available: true,
      ...latest,
      url: `/api/desktop/download?${q}`,
      ...(latest.sha256 ? { sha256Url: `/api/desktop/download?${q}&part=sha256` } : {}),
    },
    { headers: { 'Cache-Control': 'no-cache' } },
  );
}
