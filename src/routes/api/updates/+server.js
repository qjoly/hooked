import { json } from '@sveltejs/kit';
import { updatesInfo } from '#lib/server/core.js';

// The latest pre-release build, the build this service runs and whether the service is behind
// (docs/updates.md). The apps ask here rather than GitHub, so the comparison is made in one place.
// `?refresh=1` asks the service to fetch again instead of answering from its hour-old copy.
export async function GET({ url }) {
  return json(await updatesInfo({ refresh: url.searchParams.get('refresh') === '1' }), {
    headers: { 'Cache-Control': 'no-cache' },
  });
}
