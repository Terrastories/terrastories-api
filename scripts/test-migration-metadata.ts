import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const rootDir = process.cwd();

interface SnapshotColumn {
  name?: string;
  notNull?: boolean;
}

interface SnapshotIndex {
  name?: string;
}

interface SnapshotTable {
  columns?: Record<string, SnapshotColumn>;
  indexes?: Record<string, SnapshotIndex>;
}

interface Snapshot {
  tables?: Record<string, SnapshotTable>;
}

async function assertSnapshotMetadata(
  label: string,
  snapshotPath: string,
  usersTableKey: string,
  communitiesTableKey: string,
  mapConfigsTableKey: string,
  themesTableKey: string
): Promise<void> {
  const snapshot = JSON.parse(
    await readFile(path.join(rootDir, snapshotPath), 'utf8')
  ) as Snapshot;
  const table = snapshot.tables?.[usersTableKey];
  assert.ok(table, `${label} snapshot must contain ${usersTableKey}`);

  const indexNames = Object.values(table.indexes ?? {})
    .map((index) => index.name)
    .filter((name): name is string => Boolean(name))
    .sort();

  for (const expected of [
    'idx_users_community_email',
    'idx_users_reset_password_token',
    'users_username_normalized_unique',
    'users_community_email_normalized_unique',
    'users_null_community_email_normalized_unique',
  ]) {
    assert.ok(
      indexNames.includes(expected),
      `${label} snapshot must declare applied authentication index ${expected}`
    );
  }

  const communitiesTable = snapshot.tables?.[communitiesTableKey];
  assert.ok(
    communitiesTable,
    `${label} snapshot must contain ${communitiesTableKey}`
  );
  const deprovisionedAtCol = communitiesTable.columns?.deprovisioned_at;
  assert.ok(
    deprovisionedAtCol,
    `${label} snapshot must declare communities.deprovisioned_at`
  );
  assert.equal(
    deprovisionedAtCol.notNull,
    false,
    `${label} snapshot communities.deprovisioned_at must be nullable`
  );

  const mapConfigsTable = snapshot.tables?.[mapConfigsTableKey];
  assert.ok(
    mapConfigsTable,
    `${label} snapshot must contain ${mapConfigsTableKey}`
  );
  for (const [col, notNull] of [
    ['mapbox_style_url', false],
    ['mapbox_access_token', false],
    ['expose_mapbox_credentials', true],
    ['mapbox_3d', true],
    ['protomaps_api_key', false],
    ['protomaps_basemap_style', false],
  ] as const) {
    const column = mapConfigsTable.columns?.[col];
    assert.ok(
      column,
      `${label} snapshot must declare community_map_configs.${col}`
    );
    assert.equal(
      column.notNull,
      notNull,
      `${label} snapshot community_map_configs.${col} notNull mismatch`
    );
  }

  const themesTable = snapshot.tables?.[themesTableKey];
  assert.ok(themesTable, `${label} snapshot must contain ${themesTableKey}`);
  const themesIndexNames = Object.values(themesTable.indexes ?? {})
    .map((index) => index.name)
    .filter((name): name is string => Boolean(name))
    .sort();
  for (const expected of [
    'idx_themes_community_id',
    'idx_themes_active',
    'idx_themes_name',
    'idx_themes_community_active',
  ]) {
    assert.ok(
      themesIndexNames.includes(expected),
      `${label} snapshot must declare themes index ${expected}`
    );
  }
}

async function main(): Promise<void> {
  console.log('🧭 Migration metadata regression gate');
  await assertSnapshotMetadata(
    'SQLite',
    'src/db/migrations/meta/0022_snapshot.json',
    'users',
    'communities',
    'community_map_configs',
    'themes'
  );
  await assertSnapshotMetadata(
    'PostgreSQL',
    'src/db/migrations/postgres/meta/0021_snapshot.json',
    'public.users',
    'public.communities',
    'public.community_map_configs',
    'public.themes'
  );
  console.log('✅ Migration metadata regression gate passed');
}

main().catch((error) => {
  console.error('❌ Migration metadata regression gate failed');
  console.error(error);
  process.exitCode = 1;
});
