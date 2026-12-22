/**
 * Explore adapter on Stage-2 migrated Rails fixture output (#198): a real Hono
 * app on the migrated SQLite database and media directory serves the payload
 * the Explore client reads, and every embedded media URL returns the migrated
 * bytes. Synthetic fixtures only (tests/fixtures/rails).
 */
import { cp, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHonoApp } from '../../src/hono-app.js';
import { createLocalStorage } from '../../src/node-storage.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import { captureRailsToBundle } from '../../src/migration/rails/capture.js';
import { transformRailsBundle } from '../../src/migration/v2/transform.js';
import {
  fixtureDir,
  loadFixtureSql,
  withIsolatedRailsDatabase,
} from './pg-test-helper.js';

const sourceUrl = process.env.RAILS_MIGRATION_TEST_DATABASE_URL;
const describeWithPostgres = sourceUrl ? describe : describe.skip;

describeWithPostgres('Explore adapter on Rails -> V2 migrated output', () => {
  let out: string;
  let sqlite: Database.Database;
  let app: ReturnType<typeof createHonoApp>;

  beforeAll(async () => {
    const work = await mkdtemp(join(tmpdir(), 'rails-explore-'));
    const bundleDir = join(work, 'bundle');
    out = join(work, 'out');
    await withIsolatedRailsDatabase(sourceUrl!, async (dbUrl, pool) => {
      await loadFixtureSql(pool, '2024');
      await captureRailsToBundle({
        sourceUrl: dbUrl,
        outputDir: bundleDir,
        blobRoot: join(fixtureDir, 'blobs'),
      });
    });
    await transformRailsBundle({
      bundleDir,
      outputDir: out,
      allowManual: true,
    });
    const runtime = await mkdtemp(join(work, 'runtime-'));
    await cp(join(out, 'v2.sqlite'), join(runtime, 'v2.sqlite'));
    await cp(join(out, 'v2-media'), join(runtime, 'media'), {
      recursive: true,
    });
    sqlite = new Database(join(runtime, 'v2.sqlite'));
    sqlite.pragma('foreign_keys = ON');
    app = createHonoApp({
      repository: new HonoFoundationRepository(drizzle(sqlite)),
      secureCookies: false,
      storage: await createLocalStorage(join(runtime, 'media')),
    });
  }, 120_000);

  afterAll(() => {
    sqlite?.close();
  });

  const fileFor = (attachmentId: number) =>
    sqlite
      .prepare(
        'SELECT f.id, f.storage_key, f.mime_type FROM attachments a JOIN files f ON f.id = a.file_id WHERE a.id = ?'
      )
      .get(attachmentId) as {
      id: string;
      storage_key: string;
      mime_type: string;
    };

  const urlFor = (attachmentId: number) =>
    'http://localhost/v2/public/communities/rio_verde/media/' +
    fileFor(attachmentId).id;

  const json = async (path: string) => {
    const response = await app.request('http://localhost' + path);
    expect(response.status, path).toBe(200);
    // Parsed test payloads are asserted field by field below.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return ((await response.json()) as any).data;
  };

  const expectMigratedBytes = async (attachmentId: number) => {
    const file = fileFor(attachmentId);
    const response = await app.request(urlFor(attachmentId));
    expect(response.status, String(attachmentId)).toBe(200);
    expect(response.headers.get('content-type')).toBe(file.mime_type);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cross-origin-resource-policy')).toBe(
      'cross-origin'
    );
    expect(
      Buffer.from(await response.arrayBuffer()).equals(
        await readFile(join(out, 'v2-media', file.storage_key))
      )
    ).toBe(true);
  };

  it('serves migrated branding on the community card and detail', async () => {
    const cards = await json('/explore/communities');
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      slug: 'rio_verde',
      displayImage: urlFor(106),
    });
    const community = await json('/explore/communities/rio_verde');
    expect(community.details.displayImage).toBe(urlFor(106));
    expect(community.details.sponsorLogos).toEqual(
      [108, 109, 110].map((id) => ({
        url: urlFor(id),
        blobId: fileFor(id).id,
      }))
    );
    expect(community.filters).toEqual(
      expect.arrayContaining([
        { label: 'village', value: 'village', category: 'type_of_place' },
        { label: 'history', value: 'history', category: 'topic' },
        {
          label: 'Comunidade Vizinha',
          value: 'Comunidade Vizinha',
          category: 'speaker_community',
        },
      ])
    );
    expect(community.points[0].properties).toMatchObject({
      photo: urlFor(102),
      thumbnail: urlFor(102),
      placenameAudio: urlFor(103),
      typeOfPlace: 'village',
    });
  });

  it('serves migrated story, speaker and place fields with playable media', async () => {
    const list = await json(
      '/explore/communities/rio_verde/stories?topic[]=history&type_of_place[]=village&speaker_community[]=Comunidade%20Vizinha'
    );
    expect(list.stories).toHaveLength(1);
    expect(list.stories[0]).toMatchObject({
      id: 30,
      topic: 'history',
      mediaContentTypes: ['image'],
      mediaPreviewUrl: urlFor(101),
    });
    const story = await json('/explore/communities/rio_verde/stories/30');
    expect(story.media).toEqual([
      { contentType: 'image/png', blob: fileFor(101).id, url: urlFor(101) },
    ]);
    expect(story.speakers).toEqual([
      expect.objectContaining({
        name: 'Maria da Silva',
        speakerCommunity: 'Comunidade Vizinha',
        birthdate: expect.stringContaining('1950-06-15'),
        photoUrl: urlFor(104),
        birthplace: { name: 'Aldeia Rio Verde' },
      }),
    ]);
    expect(story.places[0]).toMatchObject({
      typeOfPlace: 'village',
      photoUrl: urlFor(102),
      placenameAudio: urlFor(103),
    });
    const place = await json('/explore/communities/rio_verde/places/50');
    expect(place).toMatchObject({
      typeOfPlace: 'village',
      placenameAudio: urlFor(103),
    });
    for (const id of [101, 102, 103, 104, 106, 108, 109, 110])
      await expectMigratedBytes(id);
  });

  it('keeps the private community, non-public stories and unbound media out', async () => {
    for (const path of [
      '/explore/communities/sierra_alta',
      '/explore/communities/sierra_alta/stories/34',
      '/explore/communities/rio_verde/stories/31',
      '/explore/communities/rio_verde/stories/32',
      '/v2/public/communities/sierra_alta/media/' + fileFor(115).id,
      '/v2/public/communities/rio_verde/media/' + fileFor(115).id,
      // user profile photos are never public
      '/v2/public/communities/rio_verde/media/' + fileFor(105).id,
    ]) {
      const response = await app.request('http://localhost' + path);
      expect(response.status, path).toBe(404);
    }
  });
});
