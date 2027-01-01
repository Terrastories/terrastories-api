/**
 * In-memory source rows and bundles for the tests of the rules of #490.
 */
import type {
  SourceRow,
  VerifiedBundle,
} from '../../src/migration/v2/bundle-reader.js';
import {
  planTransform,
  type Repair,
  type TransformOptions,
  type TransformPlan,
} from '../../src/migration/v2/plan.js';

export const BCRYPT = '$2b$10$' + 'abcdefghijklmnopqrstuu' + 'A'.repeat(31);
export const STAMP = '2024-01-02 03:04:05';
export const YEAR_19 = '0019-05-06 10:20:30';
export const msOf19 = Date.parse(YEAR_19.replace(' ', 'T') + 'Z');

export type Tables = Record<string, SourceRow[]>;

export function bundleOf(
  tables: Tables,
  manifest: { complete?: boolean } = {}
): VerifiedBundle {
  const complete = manifest.complete ?? true;
  return {
    dir: '/nonexistent',
    manifestSha256: 'x',
    manifest: {
      complete,
      blobSelection: {
        mode: complete ? 'all' : 'community_allowlist',
        selectors: [],
        communities: [],
      },
      tables: {},
      blobs: [],
    },
    tableNames: Object.keys(tables).sort(),
    rows: (table: string) => tables[table] ?? [],
    close: () => undefined,
  } as unknown as VerifiedBundle;
}

export const community = (
  id: string,
  extra: Partial<SourceRow> = {}
): SourceRow => ({
  id,
  name: 'Community ' + id,
  slug: 'community-' + id,
  description: null,
  public: 'true',
  locale: 'en',
  country: null,
  beta: 'false',
  created_at: STAMP,
  updated_at: STAMP,
  ...extra,
});

/** An administrator with a working password, unless `extra` says otherwise. */
export const user = (
  id: string,
  communityId: string | null,
  extra: Partial<SourceRow> = {}
): SourceRow => ({
  id,
  email: 'person' + id + '@example.test',
  username: 'person' + id,
  name: null,
  role: communityId === null ? '100' : '2',
  super_admin: communityId === null ? 'true' : 'false',
  community_id: communityId,
  encrypted_password: BCRYPT,
  created_at: STAMP,
  updated_at: STAMP,
  ...extra,
});

export const member = (
  id: string,
  communityId: string,
  extra = {}
): SourceRow => user(id, communityId, { role: '0', ...extra });

export const story = (
  id: string,
  communityId: string,
  extra: Partial<SourceRow> = {}
): SourceRow => ({
  id,
  title: 'Story ' + id,
  desc: null,
  language: 'en',
  permission_level: '0',
  community_id: communityId,
  date_interviewed: null,
  interview_location_id: null,
  interviewer_id: null,
  topic: null,
  created_at: STAMP,
  updated_at: STAMP,
  ...extra,
});

export const place = (
  id: string,
  communityId: string,
  extra: Partial<SourceRow> = {}
): SourceRow => ({
  id,
  name: 'Place ' + id,
  description: null,
  community_id: communityId,
  lat: null,
  long: null,
  type_of_place: null,
  region: null,
  created_at: STAMP,
  updated_at: STAMP,
  ...extra,
});

export const speaker = (
  id: string,
  communityId: string,
  extra: Partial<SourceRow> = {}
): SourceRow => ({
  id,
  name: 'Speaker ' + id,
  community_id: communityId,
  birthdate: null,
  birthplace_id: null,
  speaker_community: null,
  created_at: STAMP,
  updated_at: STAMP,
  ...extra,
});

export const theme = (
  id: string,
  communityId: string,
  extra: Partial<SourceRow> = {}
): SourceRow => ({
  id,
  active: 'true',
  mapbox_style_url: null,
  mapbox_access_token: null,
  center_lat: null,
  center_long: null,
  sw_boundary_lat: null,
  sw_boundary_long: null,
  ne_boundary_lat: null,
  ne_boundary_long: null,
  zoom: null,
  pitch: null,
  bearing: null,
  mapbox_3d: null,
  map_projection: null,
  community_id: communityId,
  protomaps_api_key: null,
  protomaps_basemap_style: null,
  expose_mapbox_credentials: 'false',
  created_at: STAMP,
  updated_at: STAMP,
  ...extra,
});

export const attachment = (
  id: string,
  recordType: string,
  recordId: string,
  blobId: string,
  name = 'photo'
): SourceRow => ({
  id,
  record_type: recordType,
  record_id: recordId,
  blob_id: blobId,
  name,
  created_at: STAMP,
});

/** Markup nested deeper than the sanitizer accepts. */
export const deep = (text: string): string =>
  '<div>'.repeat(129) + text + '</div>'.repeat(129);

/**
 * Two public communities with an administrator each. A row given for a table
 * replaces that table; extra users and communities are added, and so are the
 * blobs named by their ids.
 */
export function scene(tables: Tables, blobs: string[] = []): VerifiedBundle {
  const users = tables.users ?? [];
  const defaults = [
    community('1', { slug: 'one' }),
    community('2', { slug: 'two' }),
  ];
  const bundle = bundleOf({
    ...tables,
    communities: [
      ...defaults.map(
        (row) => tables.communities?.find((given) => given.id === row.id) ?? row
      ),
      ...(tables.communities ?? []).filter(
        (row) => row.id !== '1' && row.id !== '2'
      ),
    ],
    users: [
      ...[user('10', '1'), user('11', '2')].filter(
        (row) => !users.some((given) => given.id === row.id)
      ),
      ...users,
    ],
  });
  (bundle.manifest as unknown as { blobs: unknown[] }).blobs = blobs.map(
    (id) => ({
      id,
      key: 'k' + id,
      byteSize: '1',
      sha256: 'x',
      disposition: 'captured',
    })
  );
  return bundle;
}

export type Plan = TransformPlan;
export const run = (tables: Tables, options?: TransformOptions): Plan =>
  planTransform(scene(tables), options);

/** community | table | id | code | action | field | counted */
export const lines = (plan: Plan, picks: Partial<Repair> = {}): string[] =>
  plan.repairs
    .filter((entry) =>
      Object.entries(picks).every(
        ([key, value]) => entry[key as keyof Repair] === value
      )
    )
    .map((entry) =>
      [
        entry.communityId,
        entry.table,
        entry.id,
        entry.code,
        entry.action,
        entry.field,
        entry.counted,
      ]
        .map(String)
        .join(' | ')
    );

export const statuses = (plan: Plan, table: string): Record<string, number> =>
  Object.fromEntries(
    Object.entries(plan.statusCounts[table] ?? {}).filter(
      ([, count]) => count !== 0
    )
  );
