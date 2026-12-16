/**
 * Real-D1 evidence for large `near` pages on the public places list (#145 S8).
 *
 * The page reload after the in-memory distance filter must stay within
 * D1's 100 bound-parameter limit per statement: a full `limit=100` page
 * plus the readable-place gate (and, when present, the bbox/near spatial
 * clauses) exceeds 100 parameters in a single `IN` list. SQLite and
 * PostgreSQL have no such limit, so only a real D1 database under workerd
 * reproduces the failure. The reload therefore loads the page ids in
 * chunks with only the readable-place gate — the ids have already passed
 * the spatial filter.
 */
import { expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/d1';
import {
  applyD1Migrations,
  startWorkerRuntime,
} from '../helpers/worker-runtime.js';
import { PublicContentRepository } from '../../src/repositories/public-content.repository.js';

const MATCHING_PLACES = 105;
const PAGE_LIMIT = 100;

it('returns a full near page (limit=100), with and without bbox, on real D1', async () => {
  const mf = startWorkerRuntime(
    "export default { fetch() { return new Response('ok'); } };"
  );
  try {
    const d1 = await mf.getD1Database('DB');
    await applyD1Migrations(d1);

    await d1
      .prepare(
        "INSERT INTO communities (id, name, slug, locale, public_stories, is_active, created_at, updated_at) VALUES (1, 'Near', 'near-d1', 'en', 1, 1, 0, 0)"
      )
      .run();
    await d1
      .prepare(
        "INSERT INTO stories (id, title, slug, community_id, privacy_level, is_restricted, language, created_at, updated_at) VALUES (1, 'Anchor story', 'anchor-story', 1, 'public', 0, 'en', 0, 0)"
      )
      .run();

    const placeStatements = Array.from({ length: MATCHING_PLACES }, (_, i) =>
      d1
        .prepare(
          'INSERT INTO places (id, name, community_id, latitude, longitude, is_restricted, created_at, updated_at) VALUES (?, ?, 1, -3, -60, 0, 0, 0)'
        )
        .bind(i + 1, `Place ${i + 1}`)
    );
    const edgeStatements = Array.from({ length: MATCHING_PLACES }, (_, i) =>
      d1
        .prepare(
          'INSERT INTO story_places (id, community_id, story_id, place_id, sort_order, created_at, updated_at) VALUES (?, 1, 1, ?, 0, 0, 0)'
        )
        .bind(i + 1, i + 1)
    );
    for (let offset = 0; offset < MATCHING_PLACES; offset += 50) {
      await d1.batch(placeStatements.slice(offset, offset + 50));
      await d1.batch(edgeStatements.slice(offset, offset + 50));
    }

    const repository = new PublicContentRepository(drizzle(d1));
    const near = { latitude: -3, longitude: -60, radiusKm: 50 };
    const expectedFirstPage = Array.from(
      { length: PAGE_LIMIT },
      (_, i) => i + 1
    );
    const expectedSecondPage = Array.from(
      { length: MATCHING_PLACES - PAGE_LIMIT },
      (_, i) => PAGE_LIMIT + i + 1
    );

    const nearOnly = await repository.listPlaces('near-d1', {
      near,
      limit: PAGE_LIMIT,
      offset: 0,
    });
    expect(nearOnly?.total).toBe(MATCHING_PLACES);
    expect(nearOnly?.places.map((place) => place.id)).toEqual(
      expectedFirstPage
    );

    const nearAndBbox = await repository.listPlaces('near-d1', {
      near,
      bbox: { west: -61, south: -4, east: -59, north: -2 },
      limit: PAGE_LIMIT,
      offset: 0,
    });
    expect(nearAndBbox?.total).toBe(MATCHING_PLACES);
    expect(nearAndBbox?.places.map((place) => place.id)).toEqual(
      expectedFirstPage
    );

    const secondPage = await repository.listPlaces('near-d1', {
      near,
      bbox: { west: -61, south: -4, east: -59, north: -2 },
      limit: PAGE_LIMIT,
      offset: PAGE_LIMIT,
    });
    expect(secondPage?.total).toBe(MATCHING_PLACES);
    expect(secondPage?.places.map((place) => place.id)).toEqual(
      expectedSecondPage
    );
  } finally {
    await mf.dispose();
  }
}, 60_000);
