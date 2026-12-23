import { and, eq, exists, isNull, ne, notExists, or, sql } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import type { Database } from '../db/index.js';
import { dialectOf, tablesFor } from '../db/dialect.js';
import {
  communityFromPhysical,
  communityVisibilityToPhysical,
  type CommunityVisibility,
} from '../policy/canonical-state.js';
import type { CommunitySpeakerStatus } from '../shared/schemas/community-reads.js';
import type { PublicMapConfigRow } from './public-communities.repository.js';
import { validateContentFreeAuditEntry } from '../shared/utils/audit-entry.js';
import { buildAuditEntryInsert } from './audit-entry.repository.js';
import {
  buildOwnerUnreferencedFilesDelete,
  buildUnreferencedFilesDelete,
  lockFileRowsForCleanup,
  toFileByteCleanups,
  type FileByteCleanup,
} from '../services/media-cleanup.service.js';

export interface CommunitySettingsUpdateInput {
  name?: string;
  description?: string | null;
  descriptionPlain?: string | null;
  locale?: string;
  country?: string | null;
  visibility?: CommunityVisibility;
}

export interface MapConfigUpsertInput {
  styleUrl: string | null;
  basemapStyle: string | null;
  /**
   * Provider fields (Mapbox/Protomaps): `undefined` keeps the stored value
   * atomically (omitted from the conflict SET); `null`/value overwrites.
   * `exposeMapboxCredentials: true` is coerced to false in SQL when the
   * community is private. A merged style/token pair mismatch makes the
   * conflict update a no-op (`pair_rejected`).
   */
  mapboxStyleUrl?: string | null;
  mapboxAccessToken?: string | null;
  exposeMapboxCredentials?: boolean;
  mapbox3d?: boolean;
  protomapsApiKey?: string | null;
  protomapsBasemapStyle?: string | null;
  centerLatitude: number | null;
  centerLongitude: number | null;
  southWestLatitude: number | null;
  southWestLongitude: number | null;
  northEastLatitude: number | null;
  northEastLongitude: number | null;
  zoom: number | null;
  pitch: number | null;
  bearing: number | null;
  threeDimensional: boolean | null;
  projection: string | null;
  staticMapFileId: string | null;
}

/**
 * Outcome of `upsertCommunityMapConfig`. `static_map_unavailable` means the
 * save named a static map file that was not, at the write itself, an active,
 * unrestricted file of the community any more (#282): typically an import
 * preview held the upload after the caller's own check. Nothing is written
 * for either refusal, not even the success audit.
 */
export type MapConfigUpsertOutcome =
  | { status: 'saved'; config: PublicMapConfigRow }
  | { status: 'pair_rejected' }
  | { status: 'static_map_unavailable' };

function buildVisibilityAuditEntry(
  communityId: number,
  actorId: number,
  nextVisibility: CommunityVisibility
) {
  return validateContentFreeAuditEntry({
    communityId,
    actorId,
    action:
      nextVisibility === 'public'
        ? 'community.visibility.public'
        : 'community.visibility.private',
    resourceType: 'community',
    resourceIds: [communityId],
    outcome: 'success',
    ipAddress: null,
    userAgent: null,
  });
}

/**
 * PostgreSQL only: one transaction-scoped lock per community that serialises a
 * speaker withdrawal or rename with an import commit that creates speakers.
 * The commit reads the withdrawn names under it, so a change that got the lock
 * first is seen and a later one waits for the commit (SPEC-V2 Appendix A.4).
 * Take it after the community row and before any speaker row.
 */
export async function lockSpeakerConsent(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any,
  communityId: number
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext('speaker:consent'), ${communityId})`
  );
}

export interface PlaceCreateInput {
  name: string;
  description: string | null;
  descriptionPlain: string | null;
  typeOfPlace: string | null;
  region: string | null;
  latitude: number | null;
  longitude: number | null;
}

export interface PlaceUpdateInput {
  name?: string;
  description?: string | null;
  descriptionPlain?: string | null;
  typeOfPlace?: string | null;
  region?: string | null;
  latitude?: number | null;
  longitude?: number | null;
}

export type PlaceDeleteOutcome = 'deleted' | 'not_found' | 'conflict';

export interface SpeakerCreateInput {
  name: string;
  birthDate: string | null;
  birthplaceId: number | null;
  affiliation: string | null;
}

export interface SpeakerUpdateInput {
  name?: string;
  birthDate?: string | null;
  birthplaceId?: number | null;
  affiliation?: string | null;
  /** `inactive` withdraws the speaker (SPEC-V2 Appendix A.4). */
  status?: CommunitySpeakerStatus;
}

export type SpeakerDeleteOutcome = 'deleted' | 'not_found' | 'conflict';

export function isNotNullConstraintError(
  err: unknown,
  seen: Set<unknown> = new Set()
): boolean {
  if (!err || typeof err !== 'object' || seen.has(err)) return false;
  seen.add(err);
  const { code, message, cause } = err as {
    code?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  if (code === '23502' || code === 'SQLITE_CONSTRAINT_NOTNULL') {
    return true;
  }
  if (
    typeof message === 'string' &&
    message.includes('NOT NULL constraint failed')
  ) {
    return true;
  }
  return cause ? isNotNullConstraintError(cause, seen) : false;
}

export function isForeignKeyConstraintError(
  err: unknown,
  seen: Set<unknown> = new Set()
): boolean {
  if (!err || typeof err !== 'object' || seen.has(err)) return false;
  seen.add(err);
  const { code, message, cause } = err as {
    code?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  if (code === '23503' || code === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
    return true;
  }
  if (
    typeof message === 'string' &&
    message.includes('FOREIGN KEY constraint failed')
  ) {
    return true;
  }
  return cause ? isForeignKeyConstraintError(cause, seen) : false;
}

export class CommunityWritesRepository {
  // Drizzle PG / better-sqlite3 / D1 share runtime methods with union-incompatible TS overloads.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly db: any;
  private readonly tables;

  constructor(readonly connection: Database | DrizzleD1Database) {
    this.db = connection;
    this.tables = tablesFor(connection);
  }

  private hasD1Batch(): boolean {
    return typeof this.db.batch === 'function';
  }

  async activeCommunityExists(communityId: number): Promise<boolean> {
    const rows = await this.db
      .select({ id: this.tables.communities.id })
      .from(this.tables.communities)
      .where(
        and(
          eq(this.tables.communities.id, communityId),
          eq(this.tables.communities.isActive, true)
        )
      )
      .limit(1);
    return rows.length > 0;
  }

  async updateCommunitySettings(
    communityId: number,
    actorId: number,
    input: CommunitySettingsUpdateInput,
    now: Date = new Date()
  ): Promise<{ updated: boolean }> {
    const buildSetPayload = () => {
      const values: Record<string, unknown> = {
        updatedAt: now,
      };
      if (input.name !== undefined) {
        values.name = input.name;
      }
      if (input.description !== undefined) {
        values.description = input.description;
        values.descriptionPlain = input.descriptionPlain ?? null;
      }
      if (input.locale !== undefined) {
        values.locale = input.locale;
      }
      if (input.country !== undefined) {
        values.country = input.country;
      }
      if (input.visibility !== undefined) {
        values.publicStories = communityVisibilityToPhysical(input.visibility);
      }
      return values;
    };

    const buildConditionalAuditInsert = (
      executor: typeof this.db,
      nextVisibility: CommunityVisibility
    ) => {
      const audit = buildVisibilityAuditEntry(
        communityId,
        actorId,
        nextVisibility
      );
      const nextPublicStories = communityVisibilityToPhysical(nextVisibility);
      return executor.insert(this.tables.auditEntries).select(
        executor
          .select({
            id: sql`NULL`.as('id'),
            communityId: this.tables.communities.id,
            actorId: sql`${audit.actorId}`.as('actor_id'),
            action: sql`${audit.action}`.as('action'),
            resourceType: sql`${audit.resourceType}`.as('resource_type'),
            resourceIds: sql`${JSON.stringify(audit.resourceIds)}`.as(
              'resource_ids'
            ),
            outcome: sql`${audit.outcome}`.as('outcome'),
            ipAddress: sql`NULL`.as('ip_address'),
            userAgent: sql`NULL`.as('user_agent'),
            createdAt: sql`${now.getTime()}`.as('created_at'),
          })
          .from(this.tables.communities)
          .where(
            and(
              eq(this.tables.communities.id, communityId),
              eq(this.tables.communities.isActive, true),
              ne(this.tables.communities.publicStories, nextPublicStories)
            )
          )
      );
    };

    const buildResetExposeMapboxQuery = (executor: typeof this.db) =>
      executor
        .update(this.tables.communityMapConfigs)
        .set({
          exposeMapboxCredentials: false,
          updatedAt: now,
        })
        .where(
          and(
            eq(this.tables.communityMapConfigs.communityId, communityId),
            eq(this.tables.communityMapConfigs.exposeMapboxCredentials, true),
            exists(
              executor
                .select({ one: sql`1` })
                .from(this.tables.communities)
                .where(
                  and(
                    eq(this.tables.communities.id, communityId),
                    eq(this.tables.communities.isActive, true)
                  )
                )
            )
          )
        );

    if (this.hasD1Batch()) {
      const updateQuery = this.db
        .update(this.tables.communities)
        .set(buildSetPayload())
        .where(
          and(
            eq(this.tables.communities.id, communityId),
            eq(this.tables.communities.isActive, true)
          )
        )
        .returning({ id: this.tables.communities.id });

      if (input.visibility !== undefined) {
        // Insert the audit entry BEFORE the update changes public_stories,
        // guarded in SQL on active + effective visibility transition so D1's
        // single atomic batch never emits a stale, duplicate, or 0-row audit.
        // Making a community private also resets expose_mapbox_credentials
        // inside the same atomic batch.
        const auditQuery = buildConditionalAuditInsert(
          this.db,
          input.visibility
        );
        const batchStatements =
          input.visibility === 'private'
            ? [auditQuery, updateQuery, buildResetExposeMapboxQuery(this.db)]
            : [auditQuery, updateQuery];
        const [, updatedRows] = await this.db.batch(batchStatements);
        return {
          updated: Array.isArray(updatedRows) && updatedRows.length > 0,
        };
      }

      const [updatedRows] = await this.db.batch([updateQuery]);
      return { updated: Array.isArray(updatedRows) && updatedRows.length > 0 };
    }

    if (dialectOf(this.connection) === 'postgresql') {
      return this.db.transaction(async (tx: typeof this.db) => {
        const existingRows = await tx
          .select({
            id: this.tables.communities.id,
            publicStories: this.tables.communities.publicStories,
            isActive: this.tables.communities.isActive,
          })
          .from(this.tables.communities)
          .where(
            and(
              eq(this.tables.communities.id, communityId),
              eq(this.tables.communities.isActive, true)
            )
          )
          .limit(1)
          .for('update');
        const existing = existingRows[0];
        if (!existing) {
          return { updated: false };
        }

        const previousVisibility = communityFromPhysical(existing).visibility;
        const nextVisibility = input.visibility ?? previousVisibility;

        const updatedRows = await tx
          .update(this.tables.communities)
          .set(buildSetPayload())
          .where(
            and(
              eq(this.tables.communities.id, communityId),
              eq(this.tables.communities.isActive, true)
            )
          )
          .returning({ id: this.tables.communities.id });

        if (updatedRows.length === 0) {
          return { updated: false };
        }

        if (input.visibility === 'private') {
          await tx
            .update(this.tables.communityMapConfigs)
            .set({
              exposeMapboxCredentials: false,
              updatedAt: now,
            })
            .where(
              and(
                eq(this.tables.communityMapConfigs.communityId, communityId),
                eq(
                  this.tables.communityMapConfigs.exposeMapboxCredentials,
                  true
                )
              )
            );
        }

        if (nextVisibility !== previousVisibility) {
          const audit = buildVisibilityAuditEntry(
            communityId,
            actorId,
            nextVisibility
          );
          await tx.insert(this.tables.auditEntries).values({
            ...audit,
            createdAt: now,
          });
        }

        return { updated: true };
      });
    }

    // better-sqlite3 transactions are synchronous
    return this.db.transaction((tx: typeof this.db) => {
      if (input.visibility !== undefined) {
        buildConditionalAuditInsert(tx, input.visibility).run();
      }

      const updated = tx
        .update(this.tables.communities)
        .set(buildSetPayload())
        .where(
          and(
            eq(this.tables.communities.id, communityId),
            eq(this.tables.communities.isActive, true)
          )
        )
        .returning({ id: this.tables.communities.id })
        .all();

      if (updated.length > 0 && input.visibility === 'private') {
        tx.update(this.tables.communityMapConfigs)
          .set({
            exposeMapboxCredentials: false,
            updatedAt: now,
          })
          .where(
            and(
              eq(this.tables.communityMapConfigs.communityId, communityId),
              eq(this.tables.communityMapConfigs.exposeMapboxCredentials, true)
            )
          )
          .run();
      }

      return { updated: updated.length > 0 };
    });
  }

  /**
   * A `files` row a map configuration may point at as its static map
   * (#282): an active, unrestricted file of the map's own community. An
   * import preview holds a staged upload by deactivating its row, so a held
   * upload never satisfies this. `findCommunityFile` answers the question
   * before a save; `upsertCommunityMapConfig` asks it again at the write
   * itself, because a preview can hold the upload in between.
   */
  private staticMapFileCondition(fileId: string, communityId: number) {
    const files = this.tables.files;
    return and(
      eq(files.id, fileId),
      eq(files.communityId, communityId),
      eq(files.isActive, true),
      isNull(files.culturalRestrictions)
    );
  }

  async findCommunityFile(
    communityId: number,
    fileId: string
  ): Promise<{ id: string } | null> {
    const rows = await this.db
      .select({ id: this.tables.files.id })
      .from(this.tables.files)
      .where(this.staticMapFileCondition(fileId, communityId))
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * PostgreSQL only: take the static map file's `files` row `FOR UPDATE`,
   * exactly as an attach does, then judge the file again under that lock.
   * A preview that holds the upload locks the same row first, so this save
   * waits and, once the preview has committed, reads the row as held. A save
   * that takes the row first makes the preview wait instead, and the
   * preview's own hold guard then refuses the upload, because this map names
   * it. Returns whether the file is usable now that no other writer can
   * change it before this transaction ends.
   */
  private async lockStaticMapFile(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    tx: any,
    fileId: string,
    communityId: number
  ): Promise<boolean> {
    const files = this.tables.files;
    const locked = (await tx
      .select({ id: files.id })
      .from(files)
      .where(eq(files.id, fileId))
      .for('update')) as Array<{ id: string }>;
    if (locked.length === 0) return false;
    const [staging] = (await tx
      .select({ id: files.id })
      .from(files)
      .where(this.staticMapFileCondition(fileId, communityId))
      .limit(1)) as Array<{ id: string }>;
    return staging !== undefined;
  }

  /** Stored Mapbox/Protomaps fields, used to preserve omitted keys on PUT. */
  async findCommunityMapConfigProviderFields(communityId: number): Promise<{
    mapboxStyleUrl: string | null;
    mapboxAccessToken: string | null;
    exposeMapboxCredentials: boolean;
    mapbox3d: boolean;
    protomapsApiKey: string | null;
    protomapsBasemapStyle: string | null;
  } | null> {
    const rows = await this.db
      .select({
        mapboxStyleUrl: this.tables.communityMapConfigs.mapboxStyleUrl,
        mapboxAccessToken: this.tables.communityMapConfigs.mapboxAccessToken,
        exposeMapboxCredentials:
          this.tables.communityMapConfigs.exposeMapboxCredentials,
        mapbox3d: this.tables.communityMapConfigs.mapbox3d,
        protomapsApiKey: this.tables.communityMapConfigs.protomapsApiKey,
        protomapsBasemapStyle:
          this.tables.communityMapConfigs.protomapsBasemapStyle,
      })
      .from(this.tables.communityMapConfigs)
      .where(eq(this.tables.communityMapConfigs.communityId, communityId))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    return {
      ...row,
      exposeMapboxCredentials: Boolean(row.exposeMapboxCredentials),
      mapbox3d: Boolean(row.mapbox3d),
    };
  }

  /**
   * Save the community's map configuration and its success audit as one
   * write on every backend.
   *
   * A save that names a static map file (`staticMapFileId`) may write only
   * while that file is still an active, unrestricted file of this community
   * (`staticMapFileCondition`). The service answers that before the save, and
   * the save answers it again itself: an import preview can hold the upload
   * in between, by deactivating its row (#282). A map that pointed at held
   * media would serve unreachable media, and its foreign key would keep the
   * held row from being deleted when the preview is discarded. The check is
   * made the way an attachment makes it (`createAttachment`): under the
   * `files` row lock on PostgreSQL, inside the transaction on SQLite, and
   * inside every statement of the batch on D1, where a statement that matches
   * no row is no error and undoes nothing.
   *
   * A save that omits `staticMapFileId` keeps the stored file: it changes no
   * file reference and is not checked.
   */
  async upsertCommunityMapConfig(
    communityId: number,
    actorId: number,
    input: MapConfigUpsertInput,
    updatedFieldNames: readonly string[],
    now: Date = new Date()
  ): Promise<MapConfigUpsertOutcome> {
    const { communityMapConfigs, communities } = this.tables;
    // Private community => false, evaluated in the same statement as the write.
    // The subquery yields the physical public flag in the column's own encoding.
    const exposeSql = sql`(select ${communities.publicStories} from ${communities} where ${communities.id} = ${communityId})`;
    const exposeValue = (input.exposeMapboxCredentials === true
      ? exposeSql
      : false) as unknown as boolean;
    // Merged (stored + incoming) style/token must be both set or both null.
    const nullTest = (
      value: string | null | undefined,
      column:
        | typeof communityMapConfigs.mapboxStyleUrl
        | typeof communityMapConfigs.mapboxAccessToken
    ) =>
      value === undefined
        ? sql`(${column} is null)`
        : value === null
          ? sql`(1 = 1)`
          : sql`(1 = 0)`;
    const pairGuard = sql`(${nullTest(input.mapboxStyleUrl, communityMapConfigs.mapboxStyleUrl)} = ${nullTest(input.mapboxAccessToken, communityMapConfigs.mapboxAccessToken)})`;
    const rowValues = {
      communityId,
      styleUrl: input.styleUrl,
      basemapStyle: input.basemapStyle,
      mapboxStyleUrl: input.mapboxStyleUrl ?? null,
      mapboxAccessToken: input.mapboxAccessToken ?? null,
      exposeMapboxCredentials: exposeValue,
      mapbox3d: input.mapbox3d ?? false,
      protomapsApiKey: input.protomapsApiKey ?? null,
      protomapsBasemapStyle: input.protomapsBasemapStyle ?? null,
      centerLatitude: input.centerLatitude,
      centerLongitude: input.centerLongitude,
      southWestLatitude: input.southWestLatitude,
      southWestLongitude: input.southWestLongitude,
      northEastLatitude: input.northEastLatitude,
      northEastLongitude: input.northEastLongitude,
      zoom: input.zoom,
      pitch: input.pitch,
      bearing: input.bearing,
      threeDimensional: input.threeDimensional,
      projection: input.projection,
      staticMapFileId: input.staticMapFileId,
      createdAt: now,
      updatedAt: now,
    };
    const conflictUpdate = {
      target: this.tables.communityMapConfigs.communityId,
      setWhere: pairGuard,
      set: {
        styleUrl: input.styleUrl,
        basemapStyle: input.basemapStyle,
        ...(input.mapboxStyleUrl !== undefined && {
          mapboxStyleUrl: input.mapboxStyleUrl,
        }),
        ...(input.mapboxAccessToken !== undefined && {
          mapboxAccessToken: input.mapboxAccessToken,
        }),
        ...(input.exposeMapboxCredentials !== undefined && {
          exposeMapboxCredentials: exposeValue,
        }),
        ...(input.mapbox3d !== undefined && { mapbox3d: input.mapbox3d }),
        ...(input.protomapsApiKey !== undefined && {
          protomapsApiKey: input.protomapsApiKey,
        }),
        ...(input.protomapsBasemapStyle !== undefined && {
          protomapsBasemapStyle: input.protomapsBasemapStyle,
        }),
        centerLatitude: input.centerLatitude,
        centerLongitude: input.centerLongitude,
        southWestLatitude: input.southWestLatitude,
        southWestLongitude: input.southWestLongitude,
        northEastLatitude: input.northEastLatitude,
        northEastLongitude: input.northEastLongitude,
        zoom: input.zoom,
        pitch: input.pitch,
        bearing: input.bearing,
        threeDimensional: input.threeDimensional,
        projection: input.projection,
        staticMapFileId: input.staticMapFileId,
        updatedAt: now,
      },
    };
    const returningColumns = {
      communityId: this.tables.communityMapConfigs.communityId,
      styleUrl: this.tables.communityMapConfigs.styleUrl,
      basemapStyle: this.tables.communityMapConfigs.basemapStyle,
      mapboxStyleUrl: this.tables.communityMapConfigs.mapboxStyleUrl,
      mapboxAccessToken: this.tables.communityMapConfigs.mapboxAccessToken,
      exposeMapboxCredentials:
        this.tables.communityMapConfigs.exposeMapboxCredentials,
      mapbox3d: this.tables.communityMapConfigs.mapbox3d,
      protomapsApiKey: this.tables.communityMapConfigs.protomapsApiKey,
      protomapsBasemapStyle:
        this.tables.communityMapConfigs.protomapsBasemapStyle,
      centerLatitude: this.tables.communityMapConfigs.centerLatitude,
      centerLongitude: this.tables.communityMapConfigs.centerLongitude,
      southWestLatitude: this.tables.communityMapConfigs.southWestLatitude,
      southWestLongitude: this.tables.communityMapConfigs.southWestLongitude,
      northEastLatitude: this.tables.communityMapConfigs.northEastLatitude,
      northEastLongitude: this.tables.communityMapConfigs.northEastLongitude,
      zoom: this.tables.communityMapConfigs.zoom,
      pitch: this.tables.communityMapConfigs.pitch,
      bearing: this.tables.communityMapConfigs.bearing,
      threeDimensional: this.tables.communityMapConfigs.threeDimensional,
      projection: this.tables.communityMapConfigs.projection,
      staticMapFileId: this.tables.communityMapConfigs.staticMapFileId,
      createdAt: this.tables.communityMapConfigs.createdAt,
      updatedAt: this.tables.communityMapConfigs.updatedAt,
    };
    const buildUpsertQuery = (executor: typeof this.db) =>
      executor
        .insert(this.tables.communityMapConfigs)
        .values(rowValues)
        .onConflictDoUpdate(conflictUpdate)
        .returning(returningColumns);

    const staticMapFileId = input.staticMapFileId ?? null;
    /**
     * "The named static map file is usable right now", to splice into the
     * WHERE of a D1 statement. Undefined when the save names no file.
     */
    const staticMapFileGuard =
      staticMapFileId === null
        ? undefined
        : exists(
            this.db
              .select({ one: sql`1` })
              .from(this.tables.files)
              .where(this.staticMapFileCondition(staticMapFileId, communityId))
          );

    const auditInput = {
      communityId,
      actorId,
      action: 'community.map_config.update',
      resourceType: 'map_config',
      // Content-free: community id followed only by opaque schema field names.
      resourceIds: [communityId, ...updatedFieldNames],
      outcome: 'success',
      ipAddress: null,
      userAgent: null,
    };

    const normalizeRow = (
      row: PublicMapConfigRow | undefined
    ): PublicMapConfigRow | null => {
      if (!row) return null;
      return {
        ...row,
        exposeMapboxCredentials: Boolean(row.exposeMapboxCredentials),
        mapbox3d: Boolean(row.mapbox3d),
      };
    };

    if (this.hasD1Batch()) {
      // Audit only when the upsert will write. The audit INSERT ... SELECT runs
      // BEFORE the upsert in the same atomic batch and evaluates the same
      // condition as the upsert's setWhere against the pre-write state: no row
      // yet (plain insert) or the merged style/token pair guard holds. A
      // guard-rejected save therefore writes no success audit row.
      const audit = validateContentFreeAuditEntry(auditInput);
      const existingConfig = this.db
        .select({ one: sql`1` })
        .from(communityMapConfigs)
        .where(eq(communityMapConfigs.communityId, communityId));
      const guardedConfig = this.db
        .select({ one: sql`1` })
        .from(communityMapConfigs)
        .where(
          and(eq(communityMapConfigs.communityId, communityId), pairGuard)
        );
      const insertAudit = this.db.insert(this.tables.auditEntries).select(
        this.db
          .select({
            id: sql`NULL`.as('id'),
            communityId: sql`${audit.communityId}`.as('community_id'),
            actorId: sql`${audit.actorId}`.as('actor_id'),
            action: sql`${audit.action}`.as('action'),
            resourceType: sql`${audit.resourceType}`.as('resource_type'),
            resourceIds: sql`${JSON.stringify(audit.resourceIds)}`.as(
              'resource_ids'
            ),
            outcome: sql`${audit.outcome}`.as('outcome'),
            ipAddress: sql`NULL`.as('ip_address'),
            userAgent: sql`NULL`.as('user_agent'),
            createdAt: sql`${now.getTime()}`.as('created_at'),
          })
          .from(communities)
          .where(
            and(
              eq(communities.id, communityId),
              or(notExists(existingConfig), exists(guardedConfig)),
              staticMapFileGuard
            )
          )
      );
      // A save that names a static map file cannot use the plain upsert: its
      // `values` row has no WHERE to carry the guard. The row is selected from
      // the community instead, under the guard, so an upload that a preview
      // held after the caller's read produces no row at all. `rowValues` in
      // the table's column order; booleans and timestamps as they are stored.
      const guardedUpsert = this.db
        .insert(this.tables.communityMapConfigs)
        .select(
          this.db
            .select({
              communityId: sql`${communityId}`,
              styleUrl: sql`${input.styleUrl}`,
              basemapStyle: sql`${input.basemapStyle}`,
              centerLatitude: sql`${input.centerLatitude}`,
              centerLongitude: sql`${input.centerLongitude}`,
              southWestLatitude: sql`${input.southWestLatitude}`,
              southWestLongitude: sql`${input.southWestLongitude}`,
              northEastLatitude: sql`${input.northEastLatitude}`,
              northEastLongitude: sql`${input.northEastLongitude}`,
              zoom: sql`${input.zoom}`,
              pitch: sql`${input.pitch}`,
              bearing: sql`${input.bearing}`,
              threeDimensional: sql`${
                input.threeDimensional === null
                  ? null
                  : input.threeDimensional
                    ? 1
                    : 0
              }`,
              projection: sql`${input.projection}`,
              staticMapFileId: sql`${staticMapFileId}`,
              createdAt: sql`${now.getTime()}`,
              updatedAt: sql`${now.getTime()}`,
              mapboxStyleUrl: sql`${input.mapboxStyleUrl ?? null}`,
              mapboxAccessToken: sql`${input.mapboxAccessToken ?? null}`,
              exposeMapboxCredentials:
                input.exposeMapboxCredentials === true ? exposeSql : sql`0`,
              mapbox3d: sql`${input.mapbox3d ? 1 : 0}`,
              protomapsApiKey: sql`${input.protomapsApiKey ?? null}`,
              protomapsBasemapStyle: sql`${input.protomapsBasemapStyle ?? null}`,
            })
            .from(communities)
            .where(and(eq(communities.id, communityId), staticMapFileGuard))
        )
        .onConflictDoUpdate(conflictUpdate)
        .returning(returningColumns);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const statements: any[] = [
        insertAudit,
        staticMapFileGuard === undefined
          ? buildUpsertQuery(this.db)
          : guardedUpsert,
      ];
      // When the file guard refuses, the batch writes nothing, and nothing in
      // that result tells the file guard from the pair guard. So the batch
      // also reads the file guard itself, in the same transaction: that
      // answer is the state the two writes were judged on, not a later one.
      const fileGuardIndex =
        staticMapFileGuard === undefined ? -1 : statements.length;
      if (staticMapFileGuard !== undefined) {
        statements.push(
          this.db
            .select({ usable: sql<number>`count(*)` })
            .from(this.tables.files)
            .where(this.staticMapFileCondition(staticMapFileId!, communityId))
        );
      }
      const results = await this.db.batch(statements);
      const rows = Array.isArray(results[1])
        ? (results[1] as PublicMapConfigRow[])
        : [];
      const saved = normalizeRow(rows[0]);
      if (saved) return { status: 'saved', config: saved };
      if (staticMapFileGuard !== undefined) {
        const probed = Array.isArray(results[fileGuardIndex])
          ? (results[fileGuardIndex][0] as { usable: unknown } | undefined)
          : undefined;
        if (Number(probed?.usable ?? 0) !== 1) {
          return { status: 'static_map_unavailable' };
        }
      }
      return { status: 'pair_rejected' };
    }

    if (dialectOf(this.connection) === 'postgresql') {
      return this.db.transaction(async (tx: typeof this.db) => {
        if (
          staticMapFileId !== null &&
          !(await this.lockStaticMapFile(tx, staticMapFileId, communityId))
        ) {
          return { status: 'static_map_unavailable' };
        }
        const rows = (await buildUpsertQuery(tx)) as PublicMapConfigRow[];
        const saved = normalizeRow(rows[0]);
        if (!saved) return { status: 'pair_rejected' };
        await buildAuditEntryInsert(tx, auditInput, now);
        return { status: 'saved', config: saved };
      });
    }

    // better-sqlite3 transactions are synchronous
    return this.db.transaction((tx: typeof this.db) => {
      if (staticMapFileId !== null) {
        // The service's read ran outside this transaction, so a preview may
        // have held the upload in between (#282): the hold deactivates the
        // row, and a held upload is no static map of this community.
        const usable = tx
          .select({ id: this.tables.files.id })
          .from(this.tables.files)
          .where(this.staticMapFileCondition(staticMapFileId, communityId))
          .limit(1)
          .all();
        if (usable.length === 0) return { status: 'static_map_unavailable' };
      }
      const rows = buildUpsertQuery(tx).all() as PublicMapConfigRow[];
      const saved = normalizeRow(rows[0]);
      if (!saved) return { status: 'pair_rejected' };
      buildAuditEntryInsert(tx, auditInput, now).run();
      return { status: 'saved', config: saved };
    });
  }

  async createPlace(
    communityId: number,
    input: PlaceCreateInput,
    now: Date = new Date()
  ): Promise<{ id: number } | null> {
    const rows = await this.db
      .insert(this.tables.places)
      .values({
        communityId,
        name: input.name,
        description: input.description,
        descriptionPlain: input.descriptionPlain,
        typeOfPlace: input.typeOfPlace,
        region: input.region,
        latitude: input.latitude,
        longitude: input.longitude,
        isRestricted: false,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: this.tables.places.id });
    return rows[0] ?? null;
  }

  async updatePlace(
    communityId: number,
    placeId: number,
    input: PlaceUpdateInput,
    now: Date = new Date()
  ): Promise<boolean> {
    const setPayload: Record<string, unknown> = {
      updatedAt: now,
    };
    if (input.name !== undefined) {
      setPayload.name = input.name;
    }
    if (input.description !== undefined) {
      setPayload.description = input.description;
      setPayload.descriptionPlain = input.descriptionPlain ?? null;
    }
    if (input.typeOfPlace !== undefined) {
      setPayload.typeOfPlace = input.typeOfPlace;
    }
    if (input.region !== undefined) {
      setPayload.region = input.region;
    }
    if (input.latitude !== undefined && input.longitude !== undefined) {
      setPayload.latitude = input.latitude;
      setPayload.longitude = input.longitude;
    }

    const rows = await this.db
      .update(this.tables.places)
      .set(setPayload)
      .where(
        and(
          eq(this.tables.places.id, placeId),
          eq(this.tables.places.communityId, communityId),
          eq(this.tables.places.isRestricted, false)
        )
      )
      .returning({ id: this.tables.places.id });
    return rows.length > 0;
  }

  private deleteOwnerAttachmentsQuery(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    executor: any,
    communityId: number,
    ownerType: 'place' | 'speaker',
    ownerId: number,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ownerGoneGuard?: any
  ) {
    const base = and(
      eq(this.tables.attachments.communityId, communityId),
      eq(this.tables.attachments.ownerType, ownerType),
      eq(this.tables.attachments.ownerId, ownerId)
    );
    return executor
      .delete(this.tables.attachments)
      .where(ownerGoneGuard ? and(base, ownerGoneGuard) : base);
  }

  private placeReferenceGuards(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    executor: any,
    communityId: number,
    placeId: number
  ) {
    return [
      notExists(
        executor
          .select({ one: sql`1` })
          .from(this.tables.storyPlaces)
          .where(
            and(
              eq(this.tables.storyPlaces.communityId, communityId),
              eq(this.tables.storyPlaces.placeId, placeId)
            )
          )
      ),
      notExists(
        executor
          .select({ one: sql`1` })
          .from(this.tables.stories)
          .where(
            and(
              eq(this.tables.stories.communityId, communityId),
              eq(this.tables.stories.interviewLocationId, placeId)
            )
          )
      ),
      notExists(
        executor
          .select({ one: sql`1` })
          .from(this.tables.speakers)
          .where(
            and(
              eq(this.tables.speakers.communityId, communityId),
              eq(this.tables.speakers.birthplaceId, placeId)
            )
          )
      ),
    ];
  }

  private speakerReferenceGuards(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    executor: any,
    communityId: number,
    speakerId: number
  ) {
    return [
      notExists(
        executor
          .select({ one: sql`1` })
          .from(this.tables.storySpeakers)
          .where(
            and(
              eq(this.tables.storySpeakers.communityId, communityId),
              eq(this.tables.storySpeakers.speakerId, speakerId)
            )
          )
      ),
      notExists(
        executor
          .select({ one: sql`1` })
          .from(this.tables.stories)
          .where(
            and(
              eq(this.tables.stories.communityId, communityId),
              eq(this.tables.stories.interviewerId, speakerId)
            )
          )
      ),
    ];
  }

  private async deleteGuardedOwner(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    table: any,
    ownerType: 'place' | 'speaker',
    communityId: number,
    ownerId: number,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    readableScope: any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    physicalOwnerScope: any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    referenceGuards: (executor: any) => any[],
    removedFiles?: FileByteCleanup[]
  ): Promise<PlaceDeleteOutcome> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const collectFiles = (rows: any) => {
      if (removedFiles) removedFiles.push(...toFileByteCleanups(rows));
    };
    // Candidates for byte cleanup are the attachments actually deleted in
    // this transaction/batch (DELETE ... RETURNING file_id), so a relation
    // inserted and cascaded away within this very operation is included.
    // Row keys arrive drizzle-mapped in production drivers; the D1-like
    // batch harness returns raw column names, so accept both spellings.
    const fileIdsOf = (rows: unknown): string[] =>
      (Array.isArray(rows)
        ? (rows as Array<{
            fileId?: string | null;
            file_id?: string | null;
          }>)
        : []
      )
        .map((row) => row.fileId ?? row.file_id ?? null)
        .filter((id): id is string => typeof id === 'string');
    try {
      if (this.hasD1Batch()) {
        // The files purge gates on the exact DELETE predicate, so the purge
        // never frees files in a batch whose owner delete will match nothing.
        // It runs inside the same batch, before the relation rows go, so a
        // crash can never leave rows behind for the owner (or a claim of
        // garbage bytes that were never released).
        const ownerDeleteScope = and(
          readableScope,
          ...referenceGuards(this.db)
        );
        const ownerDeleteGuard = exists(
          this.db
            .select({ one: sql`1` })
            .from(table)
            .where(ownerDeleteScope)
        );
        const deleteOwner = this.db
          .delete(table)
          .where(ownerDeleteScope)
          .returning({ id: table.id });

        const ownerGoneGuard = notExists(
          this.db
            .select({ one: sql`1` })
            .from(table)
            .where(physicalOwnerScope)
        );
        const deleteAttachments = this.deleteOwnerAttachmentsQuery(
          this.db,
          communityId,
          ownerType,
          ownerId,
          ownerGoneGuard
        ).returning({ fileId: this.tables.attachments.fileId });

        const existingOwnerCheck = this.db
          .select({ id: table.id })
          .from(table)
          .where(readableScope)
          .limit(1);

        // One atomic batch: files purge first (the still-present attachments
        // are the evidence), then owner and attachments, then an owner-existence
        // check for the conflict verdict.
        const [purgeRows, deletedRows, , existingRows] = await this.db.batch([
          ...buildOwnerUnreferencedFilesDelete(
            this.db,
            this.connection,
            { communityId, ownerType, ownerId },
            ownerDeleteGuard
          ),
          deleteOwner,
          deleteAttachments,
          existingOwnerCheck,
        ]);

        if (!Array.isArray(deletedRows) || deletedRows.length === 0) {
          return Array.isArray(existingRows) && existingRows.length > 0
            ? 'conflict'
            : 'not_found';
        }
        collectFiles(Array.isArray(purgeRows) ? (purgeRows as never) : []);
        return 'deleted';
      }

      if (dialectOf(this.connection) === 'postgresql') {
        return await this.db.transaction(async (tx: typeof this.db) => {
          const existingRows = await tx
            .select({ id: table.id })
            .from(table)
            .where(readableScope)
            .limit(1)
            .for('update');
          if (existingRows.length === 0) {
            return 'not_found';
          }

          const deleted = await tx
            .delete(table)
            .where(and(readableScope, ...referenceGuards(tx)))
            .returning({ id: table.id });

          if (deleted.length === 0) {
            return 'conflict';
          }

          const deletedAttachments = await this.deleteOwnerAttachmentsQuery(
            tx,
            communityId,
            ownerType,
            ownerId
          ).returning({ fileId: this.tables.attachments.fileId });
          const fileIds = fileIdsOf(deletedAttachments);
          // Lock the candidate rows before the guarded delete so an attach that
          // is still uncommitted cannot have its relation cascaded away (see
          // lockFileRowsForCleanup).
          const lockedFileIds = await lockFileRowsForCleanup(
            tx,
            this.connection,
            fileIds
          );
          collectFiles(
            (
              await Promise.all(
                buildUnreferencedFilesDelete(tx, this.connection, lockedFileIds)
              )
            ).flat()
          );
          return 'deleted';
        });
      }

      // better-sqlite3 synchronous transaction
      return this.db.transaction((tx: typeof this.db) => {
        const deleted = tx
          .delete(table)
          .where(and(readableScope, ...referenceGuards(tx)))
          .returning({ id: table.id })
          .all();

        if (deleted.length > 0) {
          const deletedAttachments = this.deleteOwnerAttachmentsQuery(
            tx,
            communityId,
            ownerType,
            ownerId
          )
            .returning({ fileId: this.tables.attachments.fileId })
            .all();
          const fileIds = fileIdsOf(deletedAttachments);
          collectFiles(
            buildUnreferencedFilesDelete(tx, this.connection, fileIds).flatMap(
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              (statement: any) => statement.returning().all()
            )
          );
          return 'deleted';
        }

        const existing = tx
          .select({ id: table.id })
          .from(table)
          .where(readableScope)
          .limit(1)
          .get();

        return existing ? 'conflict' : 'not_found';
      });
    } catch (err) {
      if (isForeignKeyConstraintError(err)) {
        return 'conflict';
      }
      throw err;
    }
  }

  async deletePlace(
    communityId: number,
    placeId: number,
    removedFiles?: FileByteCleanup[]
  ): Promise<PlaceDeleteOutcome> {
    const physicalScope = and(
      eq(this.tables.places.id, placeId),
      eq(this.tables.places.communityId, communityId)
    );
    const readableScope = and(
      physicalScope,
      eq(this.tables.places.isRestricted, false)
    );
    return this.deleteGuardedOwner(
      this.tables.places,
      'place',
      communityId,
      placeId,
      readableScope,
      physicalScope,
      (executor) => this.placeReferenceGuards(executor, communityId, placeId),
      removedFiles
    );
  }

  async findCommunityUnrestrictedPlace(
    communityId: number,
    placeId: number
  ): Promise<{ id: number } | null> {
    const rows = await this.db
      .select({ id: this.tables.places.id })
      .from(this.tables.places)
      .where(
        and(
          eq(this.tables.places.id, placeId),
          eq(this.tables.places.communityId, communityId),
          eq(this.tables.places.isRestricted, false)
        )
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async createSpeaker(
    communityId: number,
    input: SpeakerCreateInput,
    now: Date = new Date()
  ): Promise<{ id: number } | null> {
    const rows = await this.db
      .insert(this.tables.speakers)
      .values({
        communityId,
        name: input.name,
        birthDate: input.birthDate,
        birthplaceId: input.birthplaceId,
        affiliation: input.affiliation,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: this.tables.speakers.id });
    return rows[0] ?? null;
  }

  /**
   * Update a speaker. A `status` that changes the stored state writes one
   * content-free audit entry in the same atomic unit; repeating the current
   * state writes none.
   */
  async updateSpeaker(
    communityId: number,
    actorId: number,
    speakerId: number,
    input: SpeakerUpdateInput,
    now: Date = new Date()
  ): Promise<boolean> {
    const { auditEntries, communities, speakers } = this.tables;
    const setPayload: Record<string, unknown> = {
      updatedAt: now,
    };
    if (input.name !== undefined) {
      setPayload.name = input.name;
    }
    if (input.birthDate !== undefined) {
      setPayload.birthDate = input.birthDate;
    }
    if (input.birthplaceId !== undefined) {
      setPayload.birthplaceId = input.birthplaceId;
    }
    if (input.affiliation !== undefined) {
      setPayload.affiliation = input.affiliation;
    }

    const scope = and(
      eq(speakers.id, speakerId),
      eq(speakers.communityId, communityId)
    );
    const buildUpdate = (executor: typeof this.db) =>
      executor
        .update(speakers)
        .set(setPayload)
        .where(scope)
        .returning({ id: speakers.id });

    const isPg = dialectOf(this.connection) === 'postgresql';
    // PostgreSQL lock order: communities (FOR KEY SHARE, which the audit entry
    // needs anyway) -> speaker consent -> speakers.
    const lockConsent = async (tx: typeof this.db) => {
      await tx
        .select({ id: communities.id })
        .from(communities)
        .where(eq(communities.id, communityId))
        .for('key share');
      await lockSpeakerConsent(tx, communityId);
    };

    if (input.status === undefined) {
      const rows =
        isPg && input.name !== undefined
          ? await this.db.transaction(async (tx: typeof this.db) => {
              await lockConsent(tx);
              return buildUpdate(tx);
            })
          : await buildUpdate(this.db);
      return rows.length > 0;
    }

    const nextActive = input.status === 'active';
    setPayload.isActive = nextActive;
    const audit = validateContentFreeAuditEntry({
      communityId,
      actorId,
      action: `speaker.status.${input.status}`,
      resourceType: 'speaker',
      resourceIds: [speakerId],
      outcome: 'success',
      ipAddress: null,
      userAgent: null,
    });

    if (isPg) {
      return this.db.transaction(async (tx: typeof this.db) => {
        await lockConsent(tx);
        const [existing] = await tx
          .select({ isActive: speakers.isActive })
          .from(speakers)
          .where(scope)
          .limit(1)
          .for('update');
        if (!existing) return false;
        const rows = await buildUpdate(tx);
        if (rows.length === 0) return false;
        if (existing.isActive !== nextActive) {
          await buildAuditEntryInsert(tx, audit, now);
        }
        return true;
      });
    }

    // SQLite and D1: the audit insert runs BEFORE the update in the same
    // atomic unit, so its SQL condition still sees the previous state.
    const buildTransitionAudit = (executor: typeof this.db) =>
      executor.insert(auditEntries).select(
        executor
          .select({
            id: sql`NULL`.as('id'),
            communityId: speakers.communityId,
            actorId: sql`${audit.actorId}`.as('actor_id'),
            action: sql`${audit.action}`.as('action'),
            resourceType: sql`${audit.resourceType}`.as('resource_type'),
            resourceIds: sql`${JSON.stringify(audit.resourceIds)}`.as(
              'resource_ids'
            ),
            outcome: sql`${audit.outcome}`.as('outcome'),
            ipAddress: sql`NULL`.as('ip_address'),
            userAgent: sql`NULL`.as('user_agent'),
            createdAt: sql`${now.getTime()}`.as('created_at'),
          })
          .from(speakers)
          .where(and(scope, ne(speakers.isActive, nextActive)))
      );

    if (this.hasD1Batch()) {
      const [, rows] = await this.db.batch([
        buildTransitionAudit(this.db),
        buildUpdate(this.db),
      ]);
      return Array.isArray(rows) && rows.length > 0;
    }

    // better-sqlite3 transactions are synchronous
    return this.db.transaction((tx: typeof this.db) => {
      buildTransitionAudit(tx).run();
      return buildUpdate(tx).all().length > 0;
    });
  }

  async deleteSpeaker(
    communityId: number,
    speakerId: number,
    removedFiles?: FileByteCleanup[]
  ): Promise<SpeakerDeleteOutcome> {
    const scope = and(
      eq(this.tables.speakers.id, speakerId),
      eq(this.tables.speakers.communityId, communityId)
    );
    return this.deleteGuardedOwner(
      this.tables.speakers,
      'speaker',
      communityId,
      speakerId,
      scope,
      scope,
      (executor) =>
        this.speakerReferenceGuards(executor, communityId, speakerId),
      removedFiles
    );
  }
}
