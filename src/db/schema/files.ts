/**
 * Files table schema with multi-database support
 *
 * Enhanced file management with community scoping, cultural protocols,
 * and comprehensive metadata for the Terrastories file upload system.
 */

import {
  pgTable,
  text as pgText,
  integer as pgInteger,
  bigint as pgBigint,
  timestamp,
  uuid as pgUuid,
  jsonb as pgJsonb,
  boolean as pgBoolean,
  index as pgIndex,
  unique,
} from 'drizzle-orm/pg-core';
import {
  sqliteTable,
  integer,
  text as sqliteText,
  customType as sqliteCustomType,
  index as sqliteIndex,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { createInsertSchema, createSelectSchema } from 'drizzle-zod';
import { z } from 'zod';
import { communitiesPg, communitiesSqlite } from './communities.js';
import { usersPg, usersSqlite } from './users.js';

/**
 * Tolerant SQLite JSON text column (#192 slice 2, Greptile P1 review).
 *
 * `sqliteText({ mode: 'json' })` JSON.parses the driver value inside
 * Drizzle's row mapping, so ANY SQLite/D1 read of a row whose legacy text
 * is not valid JSON (e.g. `'not json'`) throws a SyntaxError before the
 * tolerant `parseJsonColumn` helper ever runs — breaking community exports
 * and every other file read for that row. This custom type keeps the same
 * DDL (`text`, so drizzle-kit produces no SQLite migration) but decodes
 * leniently: `fromDriver` parses
 * when it can and returns the raw string when it cannot, leaving the
 * decision to `parseJsonColumn` and the gates that use it.
 *
 * `toDriver` stores objects as single-encoded JSON text, exactly like
 * JSON mode. A value that is already a string (a legacy code path that
 * pre-encoded with JSON.stringify before #192) is stored as-is instead of
 * being double-encoded; on read it decodes one layer here and the helper
 * decodes any remaining layer, as before.
 */
const sqliteTolerantJsonText = sqliteCustomType<{
  data: unknown;
  driverData: string;
}>({
  dataType() {
    return 'text';
  },
  toDriver(value: unknown): string {
    return typeof value === 'string' ? value : JSON.stringify(value);
  },
  fromDriver(value: string): unknown {
    if (typeof value !== 'string') {
      return value;
    }
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  },
});

// PostgreSQL table for production
export const filesPg = pgTable(
  'files',
  {
    id: pgUuid('id').primaryKey().defaultRandom(),
    filename: pgText('filename').notNull(),
    originalName: pgText('original_name').notNull(),
    path: pgText('path').notNull(),
    storageKey: pgText('storage_key'),
    url: pgText('url').notNull(),
    mimeType: pgText('mime_type').notNull(),
    size: pgBigint('size', { mode: 'number' }).notNull(),
    byteSize: pgBigint('byte_size', { mode: 'number' }),
    checksum: pgText('checksum'),
    communityId: pgInteger('community_id').references(() => communitiesPg.id),
    uploadedBy: pgInteger('uploaded_by').references(() => usersPg.id),
    // #192 slice 2: both dialects are JSON-mode columns. Writers pass
    // OBJECTS, never `JSON.stringify` output — the pre-#192 V1 encoding,
    // which PostgreSQL kept as a jsonb STRING scalar and which this column
    // would store as a string too. `metadata` is free-form: V1 file metadata
    // ({ width, height, ... }) and V2 upload metadata both live here.
    metadata: pgJsonb('metadata').$type<Record<string, unknown>>(),
    culturalRestrictions: pgJsonb(
      'cultural_restrictions'
    ).$type<CulturalRestrictions>(),
    isActive: pgBoolean('is_active').default(true).notNull(),
    createdAt: timestamp('created_at', { precision: 3 }).notNull(),
    updatedAt: timestamp('updated_at', { precision: 3 }).notNull(),
  },
  (table) => ({
    // Community isolation index for data sovereignty
    communityIdx: pgIndex('files_community_idx').on(table.communityId),
    // User files index for performance
    userIdx: pgIndex('files_user_idx').on(table.uploadedBy),
    // MIME type index for filtering
    mimeTypeIdx: pgIndex('files_mime_type_idx').on(table.mimeType),
    // Orphan sweeper reference checks (#140): both lookups must stay indexed.
    storageKeyIdx: pgIndex('files_storage_key_idx').on(table.storageKey),
    pathIdx: pgIndex('files_path_idx').on(table.path),
    // Active files index
    activeIdx: pgIndex('files_active_idx').on(table.isActive),
    // Created date index for ordering
    createdAtIdx: pgIndex('files_created_at_idx').on(table.createdAt),
    // Parent key for the composite tenant FK from community_media (#186)
    communityIdIdUnique: unique('files_community_id_id_unique').on(
      table.communityId,
      table.id
    ),
  })
);

// SQLite table for development/testing
export const filesSqlite = sqliteTable(
  'files',
  {
    id: sqliteText('id')
      .primaryKey()
      .$defaultFn(() => {
        // Generate UUID for SQLite
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(
          /[xy]/g,
          function (c) {
            const r = (Math.random() * 16) | 0;
            const v = c === 'x' ? r : (r & 0x3) | 0x8;
            return v.toString(16);
          }
        );
      }),
    filename: sqliteText('filename').notNull(),
    originalName: sqliteText('original_name').notNull(),
    path: sqliteText('path').notNull(),
    storageKey: sqliteText('storage_key'),
    url: sqliteText('url').notNull(),
    mimeType: sqliteText('mime_type').notNull(),
    size: integer('size').notNull(),
    byteSize: integer('byte_size'),
    checksum: sqliteText('checksum'),
    communityId: integer('community_id').references(() => communitiesSqlite.id),
    uploadedBy: integer('uploaded_by').references(() => usersSqlite.id),
    // The tolerant custom JSON text type above changes NO DDL: the column
    // stays plain `text` holding JSON text, stringified on write and parsed
    // on read like the jsonb pair above — except non-JSON legacy text comes
    // back as the raw string instead of throwing in the driver mapping, so
    // no SQLite/D1 migration is needed and no read breaks. A value that
    // still decodes to a JSON string is decoded again on read
    // (`parseJsonColumn`).
    metadata:
      sqliteTolerantJsonText('metadata').$type<Record<string, unknown>>(),
    culturalRestrictions: sqliteTolerantJsonText(
      'cultural_restrictions'
    ).$type<CulturalRestrictions>(),
    isActive: integer('is_active', { mode: 'boolean' }).default(true).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => ({
    communityIdx: sqliteIndex('files_community_idx').on(table.communityId),
    userIdx: sqliteIndex('files_user_idx').on(table.uploadedBy),
    mimeTypeIdx: sqliteIndex('files_mime_type_idx').on(table.mimeType),
    // Orphan sweeper reference checks (#140): both lookups must stay indexed.
    storageKeyIdx: sqliteIndex('files_storage_key_idx').on(table.storageKey),
    pathIdx: sqliteIndex('files_path_idx').on(table.path),
    activeIdx: sqliteIndex('files_active_idx').on(table.isActive),
    createdAtIdx: sqliteIndex('files_created_at_idx').on(table.createdAt),
    // Parent key for the composite tenant FK from community_media (#186)
    communityIdIdUnique: uniqueIndex('files_community_id_id_unique').on(
      table.communityId,
      table.id
    ),
  })
);

// Dynamic table selection based on database type
export async function getFilesTable() {
  const { getConfig } = await import('../../shared/config/index.js');
  const config = getConfig();
  const isPostgres =
    config.database.url.startsWith('postgresql://') ||
    config.database.url.startsWith('postgres://');
  return isPostgres ? filesPg : filesSqlite;
}

// File metadata schema for validation
export const FileMetadataSchema = z
  .object({
    width: z.number().optional(),
    height: z.number().optional(),
    duration: z.number().optional(),
    fps: z.number().optional(),
    bitrate: z.number().optional(),
    channels: z.number().optional(),
    sampleRate: z.number().optional(),
    codec: z.string().optional(),
    exif: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const CulturalRestrictionsSchema = z
  .object({
    elderOnly: z.boolean().optional(),
    ceremonialUse: z.boolean().optional(),
    seasonalAccess: z
      .object({
        startMonth: z.number().min(1).max(12),
        endMonth: z.number().min(1).max(12),
      })
      .optional(),
    accessLevel: z
      .enum(['public', 'community', 'family', 'individual'])
      .optional(),
    permission: z
      .object({
        required: z.boolean(),
        grantedBy: z.array(z.string()),
      })
      .optional(),
  })
  .strict();

// Zod schemas for validation - use SQLite schema for broader compatibility
export const insertFileSchema = createInsertSchema(filesSqlite, {
  filename: z
    .string()
    .min(1, 'Filename cannot be empty')
    .max(255, 'Filename too long'),
  originalName: z
    .string()
    .min(1, 'Original name cannot be empty')
    .max(255, 'Original name too long'),
  path: z.string().min(1, 'Path cannot be empty'),
  url: z.string().url('Invalid URL format'),
  mimeType: z
    .string()
    .regex(/^[a-z]+\/[a-z0-9\-+.]+$/i, 'Invalid MIME type format'),
  size: z.number().int().positive('File size must be positive'),
  communityId: z
    .number()
    .int()
    .positive('Community ID must be a positive integer'),
  uploadedBy: z.number().int().positive('User ID must be a positive integer'),
  metadata: FileMetadataSchema.optional(),
  culturalRestrictions: CulturalRestrictionsSchema.optional(),
  isActive: z.boolean().default(true),
});

export const selectFileSchema = createSelectSchema(filesSqlite);

// Update schema (all fields optional except ID)
export const updateFileSchema = insertFileSchema
  .extend({
    isActive: insertFileSchema.shape.isActive.removeDefault(),
  })
  .partial()
  .extend({
    id: z.string().uuid('Invalid file ID'),
    updatedAt: z.date().optional(),
  });

// TypeScript types
export type File = typeof filesSqlite.$inferSelect;
export type NewFile = typeof filesSqlite.$inferInsert;
export type UpdateFile = z.infer<typeof updateFileSchema>;
export type FileMetadata = z.infer<typeof FileMetadataSchema>;
export type CulturalRestrictions = z.infer<typeof CulturalRestrictionsSchema>;

// Helper type for file upload results
export interface FileUploadResult {
  id: string;
  filename: string;
  originalName: string;
  path: string;
  url: string;
  size: number;
  mimeType: string;
  communityId: number | null;
  uploadedBy: number | null;
  metadata?: FileMetadata;
  culturalRestrictions?: CulturalRestrictions;
  createdAt: Date;
}

// Helper type for file upload options
export interface FileUploadOptions {
  maxSize?: number;
  allowedTypes?: string[];
  communityId: number;
  uploadedBy: number;
  generateUniqueName?: boolean;
  culturalRestrictions?: CulturalRestrictions;
}

// Use SQLite table as default export for Drizzle Kit compatibility
export const files = filesSqlite;
// Export the PostgreSQL table for production use
export { filesPg as filesPostgres };
