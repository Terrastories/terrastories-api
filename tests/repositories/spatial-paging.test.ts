/**
 * Bounded SQL-side spatial paging (#192 S22).
 *
 * The `near` queries prefilter by a bounding box and then filter by exact
 * distance, order and page. Before this slice, public and V1 near searches
 * loaded every bbox candidate into memory and paged in JavaScript, so a
 * `limit=1` request still fetched the whole candidate set. These tests run the
 * repositories through a counting client and require that no statement of a
 * `limit=L` request returns more than L rows, which the in-memory paging
 * cannot satisfy (its candidate scan returns every bbox match).
 */
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PlaceRepository } from '../../src/repositories/place.repository.js';
import { PublicContentRepository } from '../../src/repositories/public-content.repository.js';

const migrationsFolder = path.join(process.cwd(), 'src/db/migrations');

interface StatementRecord {
  sql: string;
  rows: number;
}

let sqlite: Database.Database;

beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  migrate(drizzle(sqlite), { migrationsFolder });
});

afterEach(() => {
  sqlite.close();
});

/**
 * Wrap the client so every executed statement records how many rows it
 * RETURNED. `prepare` is the only entry point the Drizzle SQLite session uses;
 * statements materialise rows through `all`/`get`, and the session calls
 * `raw()` first whenever it maps result rows, so `raw` is wrapped too.
 */
function countingClient(records: StatementRecord[]): Database.Database {
  const wrapStatement = (statement: Database.Statement): Database.Statement =>
    new Proxy(statement, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (property === 'raw') {
          return () => wrapStatement(target.raw());
        }
        if (property === 'all' || property === 'get') {
          return (...args: unknown[]) => {
            const result = (value as (...a: unknown[]) => unknown).apply(
              target,
              args
            );
            const rows = Array.isArray(result)
              ? result.length
              : result === undefined
                ? 0
                : 1;
            records.push({ sql: target.source, rows });
            return result;
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Database.Statement;
  return new Proxy(sqlite, {
    get(target, property) {
      if (property === 'prepare') {
        return (source: string) => wrapStatement(target.prepare(source));
      }
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Database.Database;
}

function seedCommunity(id = 1): void {
  sqlite
    .prepare(
      "INSERT INTO communities (id, name, slug, locale, public_stories, is_active, created_at, updated_at) VALUES (?, 'Spatial', 'spatial-spy', 'en', 1, 1, 0, 0)"
    )
    .run(id);
}

function seedPlaces(
  rows: Array<{ id: number; latitude: number; longitude: number }>
): void {
  const statement = sqlite.prepare(
    'INSERT INTO places (id, name, community_id, latitude, longitude, is_restricted, created_at, updated_at) VALUES (?, ?, 1, ?, ?, 0, 0, 0)'
  );
  for (const row of rows) {
    statement.run(row.id, `Place ${row.id}`, row.latitude, row.longitude);
  }
}

function seedPublicStory(placeIds: number[]): void {
  sqlite
    .prepare(
      "INSERT INTO stories (id, title, slug, community_id, privacy_level, is_restricted, language, created_at, updated_at) VALUES (1, 'Spatial story', 'spatial-story', 1, 'public', 0, 'en', 0, 0)"
    )
    .run();
  const statement = sqlite.prepare(
    'INSERT INTO story_places (id, community_id, story_id, place_id, sort_order, created_at, updated_at) VALUES (?, 1, 1, ?, 0, 0, 0)'
  );
  placeIds.forEach((placeId, index) => statement.run(index + 1, placeId));
}

function expectBounded(records: StatementRecord[], limit: number): void {
  // A spy that recorded nothing would pass the row bound vacuously.
  expect(records.length).toBeGreaterThan(0);
  const over = records.filter((record) => record.rows > limit);
  expect(over).toEqual([]);
}

describe('bounded SQL-side spatial paging (#192 S22)', () => {
  it('V1 near search: distance-then-id order, exact total, and a limit=2 request never returns more than 2 rows per statement', async () => {
    seedCommunity();
    seedPlaces([
      { id: 1, latitude: 0, longitude: 0.05 }, // ~5.6 km
      { id: 2, latitude: 0, longitude: 0.01 }, // ~1.1 km (nearest)
      { id: 3, latitude: 0, longitude: 0.01 }, // ties with id 2 -> id tie-break
      { id: 4, latitude: 0, longitude: 0.2 }, // ~22.2 km
      { id: 5, latitude: 0.4, longitude: 0.4 }, // in bbox, ~62.8 km > radius
    ]);
    const records: StatementRecord[] = [];
    const repository = new PlaceRepository(drizzle(countingClient(records)));

    const first = await repository.searchNear({
      communityId: 1,
      latitude: 0,
      longitude: 0,
      radiusKm: 50,
      page: 1,
      limit: 2,
    });
    expect(first.total).toBe(4);
    expect(first.pages).toBe(2);
    expect(first.data.map((place) => place.id)).toEqual([2, 3]);
    expectBounded(records, 2);

    records.length = 0;
    const second = await repository.searchNear({
      communityId: 1,
      latitude: 0,
      longitude: 0,
      radiusKm: 50,
      page: 2,
      limit: 2,
    });
    expect(second.total).toBe(4);
    expect(second.data.map((place) => place.id)).toEqual([1, 4]);
    expectBounded(records, 2);
  });

  it('V1 near search: a symmetric east/west pair around a non-zero origin ties and keeps id order', async () => {
    seedCommunity();
    // Same latitude as the origin, 0.01 degrees west (id 2) and east (id 3):
    // the same great-circle distance. The old term converted each endpoint to
    // radians before subtracting, so the two half-deltas differed by an ulp
    // and the east place sorted first, ahead of its lower id.
    seedPlaces([
      { id: 2, latitude: -3, longitude: -60.01 },
      { id: 3, latitude: -3, longitude: -59.99 },
    ]);
    const repository = new PlaceRepository(drizzle(sqlite));

    const result = await repository.searchNear({
      communityId: 1,
      latitude: -3,
      longitude: -60,
      radiusKm: 5,
      page: 1,
      limit: 10,
    });
    expect(result.total).toBe(2);
    expect(result.data.map((place) => place.id)).toEqual([2, 3]);
  });

  it('public near list: keeps id order and exact totals, and a limit=1 request never returns more than 1 row per statement', async () => {
    seedCommunity();
    seedPlaces([
      { id: 1, latitude: -3, longitude: -59.95 }, // ~5.6 km, listed first by id
      { id: 2, latitude: -3, longitude: -60 }, // 0 km (nearest)
      { id: 3, latitude: -3.05, longitude: -60.05 }, // ~7.4 km
      { id: 4, latitude: -3.08, longitude: -60.08 }, // in bbox, ~12.6 km > radius
    ]);
    seedPublicStory([1, 2, 3, 4]);
    const records: StatementRecord[] = [];
    const repository = new PublicContentRepository(
      drizzle(countingClient(records))
    );

    const near = { latitude: -3, longitude: -60, radiusKm: 10 };
    const first = await repository.listPlaces('spatial-spy', {
      near,
      limit: 1,
      offset: 0,
    });
    expect(first?.total).toBe(3);
    expect(first?.places.map((place) => place.id)).toEqual([1]);
    expectBounded(records, 1);

    records.length = 0;
    const second = await repository.listPlaces('spatial-spy', {
      near,
      limit: 1,
      offset: 1,
    });
    expect(second?.total).toBe(3);
    expect(second?.places.map((place) => place.id)).toEqual([2]);
    expectBounded(records, 1);
  });
});
