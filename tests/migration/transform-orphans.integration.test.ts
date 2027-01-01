import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  captureRailsToBundle,
  type RailsCaptureManifest,
} from '../../src/migration/rails/capture.js';
import { transformRailsBundle } from '../../src/migration/v2/transform.js';
import {
  fixtureDir,
  loadFixtureSql,
  withIsolatedRailsDatabase,
} from './pg-test-helper.js';

const sourceUrl = process.env.RAILS_MIGRATION_TEST_DATABASE_URL;
const describeWithPostgres = sourceUrl ? describe : describe.skip;

interface ReportRow {
  table: string;
  id: string;
  code: string;
  action: string;
  counted: boolean;
}
const line = (row: ReportRow): string =>
  row.table +
  '#' +
  row.id +
  ' ' +
  row.code +
  ' ' +
  row.action +
  ' ' +
  row.counted;
const ORPHAN_TABLES =
  /^(places_stories|speaker_stories|media|active_storage_attachments)#/;

describeWithPostgres('Stage-2 orphan rows and media attribution', () => {
  let workDir: string;
  let fullBundle: string;
  let scopedBundle: string;
  /** The source of `scopedBundle`, captured completely. */
  let trimmedBundle: string;
  let counter = 0;
  let lastOutput = '';

  const run = (
    bundleDir: string,
    options: { communities?: string[]; allowManual?: boolean }
  ) => {
    lastOutput = join(workDir, 'out-' + counter++);
    return transformRailsBundle({
      bundleDir,
      outputDir: lastOutput,
      allowManual: true,
      ...options,
    });
  };
  const codes = (manual: Array<{ table: string; id: string; code: string }>) =>
    Object.fromEntries(manual.map((m) => [m.table + '#' + m.id, m.code]));
  /** `migration-report.json` of the last run. */
  const report = async (): Promise<{
    communities: Array<{ communityId: number; rows: ReportRow[] }>;
    operator: { rows: ReportRow[] };
  }> =>
    JSON.parse(
      await readFile(join(lastOutput, 'migration-report.json'), 'utf8')
    );
  /** The link rows of the report by community, as `table#id code action`. */
  const reportLinks = async (): Promise<Array<[number, string[]]>> =>
    (await report()).communities.map((part) => [
      part.communityId,
      part.rows
        .filter((row) => row.table.endsWith('_stories'))
        .map((row) => line(row)),
    ]);

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'rails-orphans-'));
    fullBundle = join(workDir, 'full');
    scopedBundle = join(workDir, 'scoped');
    trimmedBundle = join(workDir, 'trimmed');
    await withIsolatedRailsDatabase(sourceUrl!, async (dbUrl, pool) => {
      await loadFixtureSql(pool, '2024');
      await pool.query(
        await readFile(join(fixtureDir, 'orphan-data.sql'), 'utf8')
      );
      await captureRailsToBundle({
        sourceUrl: dbUrl,
        outputDir: fullBundle,
        blobRoot: join(fixtureDir, 'blobs'),
      });
      // Stage 1 rejects scoped captures with unknown attachment record types, so
      // the unknown-type attachment only exists in the full bundle.
      await pool.query('DELETE FROM active_storage_attachments WHERE id = 121');
      await captureRailsToBundle({
        sourceUrl: dbUrl,
        outputDir: trimmedBundle,
        blobRoot: join(fixtureDir, 'blobs'),
      });
      await captureRailsToBundle({
        sourceUrl: dbUrl,
        outputDir: scopedBundle,
        blobRoot: join(fixtureDir, 'blobs'),
        communities: ['rio_verde'],
      });
    });
  }, 120_000);

  it('full run: a complete source leaves every orphan out by a rule, with its code', async () => {
    const result = await run(fullBundle, {});
    // No orphan is MANUAL any more; only what no rule covers still stops the
    // run. Attachment 121 is of a record type V2 does not know, whose owner may
    // well exist: it is not an orphan.
    expect(
      Object.entries(codes(result.manual)).filter(([key]) =>
        ORPHAN_TABLES.test(key)
      )
    ).toEqual([
      ['active_storage_attachments#121', 'attachment_unattributable'],
    ]);
    const links = await reportLinks();
    const of = (communityId: number): string[] =>
      links.find(([id]) => id === communityId)?.[1] ?? [];
    expect(of(10)).toEqual([
      'places_stories#90 story_missing left_out true',
      'places_stories#91 place_missing left_out true',
      'speaker_stories#90 story_missing left_out true',
      'speaker_stories#91 speaker_missing left_out true',
    ]);
    expect(of(11)).toEqual([
      'places_stories#93 story_missing left_out true',
      'speaker_stories#93 story_missing left_out true',
    ]);
    // Rows that belong to no community are for the operator. The attachment of
    // media 72 only follows that row, so it does not count.
    expect((await report()).operator.rows.map(line)).toEqual([
      'active_storage_attachments#120 media_owner_not_imported archived false',
      'media#72 media_story_missing archived true',
      'media#73 media_story_missing archived true',
      'places_stories#92 orphan_edge left_out true',
      'speaker_stories#92 orphan_edge left_out true',
    ]);
    expect(result.dispositions.places_stories).toMatchObject({
      imported: 5,
      archived: 4,
    });
    expect(result.dispositions.speaker_stories).toMatchObject({
      imported: 4,
      archived: 4,
    });
    expect(result.dispositions.media).toMatchObject({
      imported: 2,
      archived: 2,
    });
    expect(result.dispositions.active_storage_attachments).toMatchObject({
      imported: 14,
      excluded_dependency: 1,
      archived: 2,
      manual: 1,
    });
    // The blob of the two attachments is archived with its bytes. The ledger
    // lists the orphan; the MANUAL one is in the manual list, not in it.
    const blob = result.media.blobs.find((entry) => entry.blobId === '112');
    expect(blob).toMatchObject({
      disposition: 'archive',
      archiveReason: 'no_accepted_attachment',
      archiveObject: 'archive-media/orphanblob01',
      attachments: [{ id: '120', status: 'archived', fileId: null }],
    });
    await expect(
      stat(join(lastOutput, 'archive-media', 'orphanblob01'))
    ).resolves.toBeDefined();
    // Without --allow-manual the run still stops, on the rows no rule covers.
    await expect(
      transformRailsBundle({
        bundleDir: fullBundle,
        outputDir: join(workDir, 'out-' + counter++),
      })
    ).rejects.toThrow(/users#201 role_super_admin_contradiction/);
  });

  it('scoped run on a complete source: the orphans of a selected community are left out by a rule; the others are not_selected', async () => {
    const result = await run(fullBundle, { communities: ['rio_verde'] });
    expect(
      Object.keys(codes(result.manual)).filter((key) => ORPHAN_TABLES.test(key))
    ).toEqual([]);
    // Only community 10 is selected; rows without an endpoint in it are not
    // reported, also not as rows of no community.
    expect(await reportLinks()).toEqual([
      [
        10,
        [
          'places_stories#90 story_missing left_out true',
          'places_stories#91 place_missing left_out true',
          'speaker_stories#90 story_missing left_out true',
          'speaker_stories#91 speaker_missing left_out true',
        ],
      ],
    ]);
    expect((await report()).operator.rows).toEqual([]);
    // both endpoints missing (92), or the survivor in community 11 (93)
    expect(result.dispositions.speaker_stories).toMatchObject({
      not_selected: 3,
      archived: 2,
    });
    for (const id of [
      'media#72',
      'media#73',
      'active_storage_attachments#120',
      'active_storage_attachments#121',
    ]) {
      expect(codes(result.manual)[id], id).toBeUndefined();
    }
    expect(result.dispositions.media).toMatchObject({
      imported: 1,
      not_selected: 3,
    });

    await run(fullBundle, { communities: ['sierra_alta'] });
    expect(await reportLinks()).toEqual([
      [
        11,
        [
          'places_stories#93 story_missing left_out true',
          'speaker_stories#93 story_missing left_out true',
        ],
      ],
    ]);
  });

  it('scoped run on a partial capture: the same result as on the complete capture', async () => {
    const result = async (bundleDir: string) => {
      const manifest = await run(bundleDir, { communities: ['rio_verde'] });
      return {
        report: await report(),
        links: await reportLinks(),
        repairs: manifest.repairs,
        manual: manifest.manual,
        sourceCounts: manifest.sourceCounts,
        dispositions: manifest.dispositions,
        canonicalCounts: manifest.canonicalCounts,
        imported: manifest.checksums.canonicalRows,
      };
    };
    const complete = await result(trimmedBundle);
    const partial = await result(scopedBundle);
    expect(partial).toEqual(complete);
    expect(partial.links).toEqual([
      [
        10,
        [
          'places_stories#90 story_missing left_out true',
          'places_stories#91 place_missing left_out true',
          'speaker_stories#90 story_missing left_out true',
          'speaker_stories#91 speaker_missing left_out true',
        ],
      ],
    ]);
    expect(
      Object.keys(codes(partial.manual)).filter((key) =>
        ORPHAN_TABLES.test(key)
      )
    ).toEqual([]);
  });

  it('scoped run: pending media is limited to rows reachable from selected communities and reconciles with Stage 1', async () => {
    const result = await run(scopedBundle, { communities: ['rio_verde'] });
    const stage1 = JSON.parse(
      await readFile(join(scopedBundle, 'manifest.json'), 'utf8')
    ) as RailsCaptureManifest;
    const { blobs, attachments } = result.pendingMedia;
    expect(blobs.filter((b) => b.status === 'pending_media_slice').length).toBe(
      stage1.totals.blobsSelected
    );
    expect(blobs.filter((b) => b.status === 'not_selected').length).toBe(
      stage1.totals.blobsNotSelected
    );
    const pending = attachments.filter(
      (a) => a.status === 'pending_media_slice'
    );
    expect(pending.length).toBeGreaterThan(0);
    expect(pending.every((a) => a.communityId === 10)).toBe(true);
    // Every pending attachment points at a blob Stage 1 actually captured.
    const captured = new Set(
      blobs.filter((b) => b.status === 'pending_media_slice').map((b) => b.id)
    );
    expect(pending.every((a) => captured.has(a.blobId))).toBe(true);
    // media: one row owned by community 10; community 11's and both orphans are not_selected
    expect(result.dispositions.media).toMatchObject({
      imported: 1,
      not_selected: 3,
      manual: 0,
    });
    expect(result.dispositions.active_storage_attachments.manual).toBe(0);
    const total = (t: string) =>
      Object.values(result.dispositions[t]!).reduce((a, b) => a + b, 0);
    expect(total('media')).toBe(result.sourceCounts.media);
  });
});
