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
