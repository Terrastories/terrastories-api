/**
 * The Hono app's own route table for the perf scenarios (#144).
 *
 * This mirrors `honoPersonaRouteTable()` in `scripts/qa/hono-fixture.ts`
 * (same `createHonoApp` stub, same `routeTableOf` filtering) so scenario
 * paths come from the real app the production runtime starts — never
 * hardcoded or invented. It is kept local to the perf slice so the perf
 * type-check graph does not pull in the QA fixture, which carries pre-existing
 * type errors that `tsconfig.scripts.json` does not include at base.
 */
import { createHonoApp } from '../../../src/hono-app.js';
import type { HonoFoundationRepository } from '../../../src/repositories/hono-foundation.repository.js';

export interface Endpoint {
  method: string;
  path: string;
}

/**
 * Every concrete-method route of `createHonoApp`: `app.use` middleware and any
 * `app.all` registration (method `ALL`) are dropped, the first concrete entry
 * wins for a path that is registered more than once (bodyLimit re-registers
 * login), and an empty table throws.
 */
export function routeTableOf(
  app: ReturnType<typeof createHonoApp>
): Endpoint[] {
  const routes: Endpoint[] = [];
  const registered = new Set<string>();
  for (const route of app.routes) {
    if (route.method === 'ALL') continue;
    const key = `${route.method} ${route.path}`;
    if (registered.has(key)) continue;
    registered.add(key);
    routes.push({ method: route.method, path: route.path });
  }
  if (routes.length === 0)
    throw new Error('Hono app registered no persona endpoints');
  return routes;
}

/** The route table of a freshly built `createHonoApp` (stub collaborators). */
export function perfRouteTable(): Endpoint[] {
  const app = createHonoApp({
    repository: { connection: null } as unknown as HonoFoundationRepository,
    storage: {
      async read() {
        return null;
      },
    },
  });
  return routeTableOf(app);
}
