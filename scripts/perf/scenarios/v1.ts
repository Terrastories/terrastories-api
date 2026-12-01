/**
 * Versioned load scenarios for the offline harness (#144, first slice).
 *
 * Every scenario path is looked up in the app's own route table
 * (`perfRouteTable()`, the local mirror of `honoPersonaRouteTable()` — see
 * `scripts/perf/lib/route-table.ts`) and the module throws at load time if a
 * path is absent, so a scenario can never invent or hardcode a route that the
 * app does not register.
 *
 * Coverage of this slice: a public read, a logged-in story read, a story
 * write, and the password-check login path. The login scenario runs at low
 * concurrency and expects only `200`: the v2 login route answers `401` for
 * EVERY rejected attempt (bad credentials and throttled attempts alike), so a
 * `401` is an UNEXPECTED error here and must never be masked as a pass. A
 * `429` only appears behind an HTTP/edge rate limiter in a later slice.
 */
import { perfRouteTable } from '../lib/route-table.js';

export const SCENARIO_VERSION = 'v1';

/** What a scenario needs from the harness to build one request. */
export interface HarnessContext {
  request: (path: string, init: RequestInit) => Promise<Response>;
  /** `ts_session=<token>` cookie header value for authenticated scenarios. */
  sessionCookie: string;
  loginEmail: string;
  derivedKey: string;
}

/** A single concrete request a scenario issues. */
export interface ScenarioRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
}

export interface Scenario {
  name: string;
  /** Key into the thresholds table (`scripts/perf/thresholds.ts`). */
  thresholdKey: string;
  method: string;
  path: string;
  /** Statuses that count as a pass; anything else is an unexpected error. */
  expectedStatuses: number[];
  /** Upper bound on parallel loops for this scenario (login stays low). */
  maxConcurrency: number;
  buildRequest: (ctx: HarnessContext, iteration: number) => ScenarioRequest;
}

const routeTable = perfRouteTable();

/** Resolve a concrete route from the app's own table or fail at load time. */
function requireRoute(method: string, path: string): string {
  const found = routeTable.find(
    (route) => route.method === method && route.path === path
  );
  if (!found)
    throw new Error(
      `scenario route ${method} ${path} is not in the Hono route table`
    );
  return found.path;
}

const JSON_HEADERS = { 'Content-Type': 'application/json' } as const;

export const scenarios: Scenario[] = [
  {
    name: 'public-read',
    thresholdKey: 'reads',
    method: 'GET',
    path: requireRoute('GET', '/v2/public/communities'),
    expectedStatuses: [200],
    maxConcurrency: Number.POSITIVE_INFINITY,
    buildRequest: (_ctx, _iteration) => ({
      method: 'GET',
      path: requireRoute('GET', '/v2/public/communities'),
      headers: {},
    }),
  },
  {
    name: 'story-read',
    thresholdKey: 'reads',
    method: 'GET',
    path: requireRoute('GET', '/v2/stories'),
    expectedStatuses: [200],
    maxConcurrency: Number.POSITIVE_INFINITY,
    buildRequest: (ctx) => ({
      method: 'GET',
      path: requireRoute('GET', '/v2/stories'),
      headers: { Cookie: ctx.sessionCookie },
    }),
  },
  {
    name: 'story-write',
    thresholdKey: 'story-write',
    method: 'POST',
    path: requireRoute('POST', '/v2/stories'),
    expectedStatuses: [201],
    maxConcurrency: Number.POSITIVE_INFINITY,
    buildRequest: (ctx, iteration) => ({
      method: 'POST',
      path: requireRoute('POST', '/v2/stories'),
      headers: { ...JSON_HEADERS, Cookie: ctx.sessionCookie },
      // The repository appends a random slug suffix, so a stable title is
      // unique per write; the iteration only keeps bodies distinct in logs.
      body: JSON.stringify({ title: `Load story ${iteration}` }),
    }),
  },
  {
    name: 'login',
    thresholdKey: 'login/password',
    method: 'POST',
    path: requireRoute('POST', '/v2/auth/login'),
    // The v2 login route answers 401 for every rejection, including throttled
    // attempts (a 429 only appears behind an HTTP/edge rate limiter in a later
    // slice). This is the successful-login scenario, so it expects only 200; a
    // 401 (bad credentials) is an UNEXPECTED error and must never be masked.
    expectedStatuses: [200],
    maxConcurrency: 2,
    buildRequest: (ctx) => ({
      method: 'POST',
      path: requireRoute('POST', '/v2/auth/login'),
      headers: { ...JSON_HEADERS },
      body: JSON.stringify({
        identifier: ctx.loginEmail,
        derivedKey: ctx.derivedKey,
      }),
    }),
  },
];
