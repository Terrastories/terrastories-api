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
 *
 * S21 adds story search, a deep place list, the `near` and `bbox` place
 * queries and a raw media upload. They authenticate against the separate
 * dataset community (`lib/scenario-app.ts`), which `PERF_PLACES` can grow past
 * 10000 places.
 */
import { createHash } from 'node:crypto';
import {
  DATASET_CENTRE,
  SCENARIO_PAGE_SIZE,
  SEARCH_TERM,
} from '../lib/dataset.js';
import { perfRouteTable } from '../lib/route-table.js';

export const SCENARIO_VERSION = 'v1';

/** What a scenario needs from the harness to build one request. */
export interface HarnessContext {
  request: (path: string, init: RequestInit) => Promise<Response>;
  /** `ts_session=<token>` cookie header value for authenticated scenarios. */
  sessionCookie: string;
  loginEmail: string;
  derivedKey: string;
  /** Cookie of the dataset community's administrator (S21 scenarios). */
  datasetCookie: string;
  /** Number of places seeded in the dataset community. */
  datasetPlaces: number;
}

/** A single concrete request a scenario issues. */
export interface ScenarioRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string | Uint8Array;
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
  /**
   * Undo what one successful request created. Runs after the scenario's
   * requests have all been timed, so it is never part of a measurement.
   */
  cleanup?: (ctx: HarnessContext, body: unknown) => Promise<void>;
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

/** Smallest valid PNG (1x1), the upload scenario's file. */
const PNG = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  )
);
const PNG_SHA256 = createHash('sha256').update(PNG).digest('hex');

/** An authenticated GET against the dataset community. */
function datasetGet(
  name: string,
  thresholdKey: string,
  route: string,
  query: (ctx: HarnessContext) => string
): Scenario {
  const path = requireRoute('GET', route);
  return {
    name,
    thresholdKey,
    method: 'GET',
    path,
    expectedStatuses: [200],
    maxConcurrency: Number.POSITIVE_INFINITY,
    buildRequest: (ctx) => ({
      method: 'GET',
      path: `${path}?${query(ctx)}`,
      headers: { Cookie: ctx.datasetCookie },
    }),
  };
}

const { latitude, longitude } = DATASET_CENTRE;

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
  datasetGet(
    'story-search',
    'search',
    '/v2/stories',
    () => `search=${SEARCH_TERM}&limit=${SCENARIO_PAGE_SIZE}`
  ),
  datasetGet(
    'place-list-deep',
    'large-list',
    '/v2/places',
    (ctx) =>
      `limit=${SCENARIO_PAGE_SIZE}&offset=${Math.floor(ctx.datasetPlaces / 2)}`
  ),
  datasetGet(
    'place-near',
    'spatial',
    '/v2/places',
    () => `near=${latitude},${longitude},10&limit=${SCENARIO_PAGE_SIZE}`
  ),
  datasetGet(
    'place-bounds',
    'spatial',
    '/v2/places',
    () =>
      `bbox=${longitude - 0.05},${latitude - 0.05},${longitude + 0.05},${latitude + 0.05}&limit=${SCENARIO_PAGE_SIZE}`
  ),
  {
    name: 'media-upload',
    thresholdKey: 'upload',
    method: 'POST',
    path: requireRoute('POST', '/v2/media'),
    expectedStatuses: [201],
    maxConcurrency: Number.POSITIVE_INFINITY,
    buildRequest: (ctx, iteration) => ({
      method: 'POST',
      path: `${requireRoute('POST', '/v2/media')}?filename=perf-${iteration}.png`,
      headers: {
        Cookie: ctx.datasetCookie,
        'Content-Type': 'image/png',
        'Content-Length': String(PNG.byteLength),
        'x-content-sha256': PNG_SHA256,
      },
      body: PNG,
    }),
    cleanup: async (ctx, body) => {
      const id = (body as { data?: { id?: unknown } } | undefined)?.data?.id;
      if (typeof id !== 'string')
        throw new Error('media-upload response carried no file id');
      const path = requireRoute('DELETE', '/v2/media/:id').replace(':id', id);
      const response = await ctx.request(path, {
        method: 'DELETE',
        headers: { Cookie: ctx.datasetCookie },
      });
      await response.arrayBuffer();
      if (!response.ok)
        throw new Error(
          `media-upload cleanup failed with status ${response.status}`
        );
    },
  },
];
