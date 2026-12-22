/**
 * The fixed dataset both perf harnesses seed (#144).
 *
 * Stories are seeded as a constant baseline BEFORE the warm-up loop. The
 * warm-up loop does exercise the `story-write` route (so the first measured
 * write is not cold), but `scripts/perf/load.ts` removes those stories again
 * before the measured phase, so `--warmup` can never grow the dataset the
 * measured `story-read` sees.
 *
 * Keep this at or below the default page limit (10, see
 * `DEFAULT_PUBLIC_PAGE_LIMIT`) so a single unpaginated `GET /v2/stories`
 * returns the whole seeded set and the `story-read` scenario measures a
 * constant workload.
 */
export const SEEDED_STORY_COUNT = 10;

/**
 * The search/spatial/upload scenarios (#144 S21) read a SECOND, private
 * community, so their dataset can grow without changing what `story-read` and
 * `public-read` measure. The default is small enough for the CI smoke; set
 * `PERF_PLACES` (for example 12000) for the large-dataset run.
 */
export const DATASET_PLACES_ENV = 'PERF_PLACES';
export const DEFAULT_DATASET_PLACES = 200;
export const MAX_DATASET_PLACES = 100_000;

/** Centre of the seeded place cloud; the `near` and `bbox` scenarios use it. */
export const DATASET_CENTRE = { latitude: -3, longitude: -60 } as const;

/** Page size the search, list and spatial scenarios request. */
export const SCENARIO_PAGE_SIZE = 20;

/** Every tenth story title carries this word; the search scenario asks for it. */
export const SEARCH_TERM = 'riverbank';

/** Stories in the dataset community: one per ten places, at least 400. */
export function datasetStoryCount(places: number): number {
  return Math.max(SCENARIO_PAGE_SIZE * 20, Math.floor(places / 10));
}

/** The requested place count, failing closed on anything but a sane integer. */
export function resolveDatasetPlaces(
  requested?: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env[DATASET_PLACES_ENV]?.trim();
  const value = requested ?? (raw ? Number(raw) : DEFAULT_DATASET_PLACES);
  if (!Number.isInteger(value) || value < 1 || value > MAX_DATASET_PLACES)
    throw new Error(
      `invalid ${DATASET_PLACES_ENV}: expected an integer from 1 to ${MAX_DATASET_PLACES}, got ${String(requested ?? raw)}`
    );
  return value;
}

/**
 * Deterministic coordinates for place `index`: a fixed lattice of about
 * 22 km by 28 km around `DATASET_CENTRE`, unique up to 12700 places.
 */
export function placeCoordinates(index: number): {
  latitude: number;
  longitude: number;
} {
  return {
    latitude: DATASET_CENTRE.latitude + (((index * 37) % 100) - 50) * 0.002,
    longitude: DATASET_CENTRE.longitude + (((index * 61) % 127) - 63) * 0.002,
  };
}
