/**
 * Every non-public /v2 route refuses a caller with no session (WF-08). The
 * table is the served app's own route table, so a new route is checked here
 * without anyone remembering it: it either answers 401 or is added to the
 * public list below, on purpose.
 */
import type { Endpoint, Journey, Step } from '../runner.js';

export const PUBLIC_V2_ROUTES: readonly string[] = [
  'POST /v2/auth/prelogin',
  'POST /v2/auth/login',
  'POST /v2/auth/recovery/redeem',
  'GET /v2/bootstrap',
  'POST /v2/bootstrap',
  'POST /v2/bootstrap/claim',
  'GET /v2/public/communities',
  'GET /v2/public/communities/:slug',
  'GET /v2/public/communities/:slug/stories',
  'GET /v2/public/communities/:slug/stories/:storyId',
  'GET /v2/public/communities/:slug/places',
  'GET /v2/public/communities/:slug/places/:placeId',
  'GET /v2/public/communities/:slug/speakers',
  'GET /v2/public/communities/:slug/speakers/:speakerId',
  'GET /v2/public/communities/:slug/media/:fileId',
];

export function anonymousDeniedJourney(routes: Endpoint[]): Journey {
  const key = (route: Endpoint) => `${route.method} ${route.path}`;
  const registered = new Set(routes.map(key));
  const stale = PUBLIC_V2_ROUTES.filter((route) => !registered.has(route));
  if (stale.length > 0)
    throw new Error(`Public routes no longer registered: ${stale.join(', ')}`);
  const steps = routes
    .filter(
      (route) =>
        route.path.startsWith('/v2/') && !PUBLIC_V2_ROUTES.includes(key(route))
    )
    .map((route): Step => ({
      name: `anonymous is refused ${key(route)}`,
      method: route.method,
      path: route.path.replace(/:\w+/g, '1'),
      expected: 401,
      headers: { cookie: '' },
      // A refusal proves nothing about the route working for anyone.
      coverage: false,
      check: (body) =>
        JSON.stringify(body) === JSON.stringify({ error: 'Unauthorized' }),
    }));
  if (steps.length === 0) throw new Error('No protected /v2 route found');
  return { persona: 'anonymous_denied', steps };
}
