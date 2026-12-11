import { json } from '@sveltejs/kit';
import { clientBuildsState } from '#lib/server/core.js';

// What the service can build for the apps, the builds it holds and where a running build stands.
export function GET() {
  return json(clientBuildsState(), { headers: { 'Cache-Control': 'no-cache' } });
}
