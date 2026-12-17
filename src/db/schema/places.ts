/**
 * Places table schema with multi-database support
 *
 * Supports PostgreSQL and SQLite/D1-compatible deployments with the same
 * latitude/longitude storage contract. Spatial calculations use portable SQL
 * scalar math (radians/sin/cos), so neither backend requires a database
 * spatial extension.
 *
 * Features:
 * - Multi-tenant data isolation via communityId
 * - Plain latitude/longitude columns on every backend
 * - Cultural significance tracking for Indigenous communities
 * - Cross-database compatibility (PostgreSQL/SQLite)
 */

import {
  pgTable,
  serial,
  text as pgText,
  integer as pgInteger,
  doublePrecision,
  boolean,
  timestamp,
  jsonb,
  index,
  unique,
} from 'drizzle-orm/pg-core';
import {
  sqliteTable,
  integer,
  text as sqliteText,
  real,
  index as sqliteIndex,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { relations } from 'drizzle-orm';
import { createInsertSchema, createSelectSchema } from 'drizzle-zod';
import { z } from 'zod';
import { communitiesPg, communitiesSqlite } from './communities.js';
import { SpatialUtils } from '../../shared/utils/spatial.js';

// Coordinate validation schemas
export const CoordinateSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});

export const GeometryPointSchema = z.object({
  type: z.literal('Point'),
  coordinates: z.tuple([z.number(), z.number()]), // [lng, lat] GeoJSON format
});

export const placesPg = pgTable(
  'places',
  {
    id: serial('id').primaryKey(),
    name: pgText('name').notNull(),
    description: pgText('description'),
    descriptionPlain: pgText('description_plain'),
    communityId: pgInteger('community_id')
      .notNull()
      .references(() => communitiesPg.id),
    latitude: doublePrecision('latitude'),
    longitude: doublePrecision('longitude'),
    typeOfPlace: pgText('type_of_place'),
    region: pgText('region'),
    mediaUrls: jsonb('media_urls').$type<string[]>().default([]),
    // Direct file URL column for dual-read capability (Issue #89)
    photoUrl: pgText('photo_url'),
    culturalSignificance: pgText('cultural_significance'),
    isRestricted: boolean('is_restricted').notNull().default(false),
    createdAt: timestamp('created_at', { precision: 3 }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { precision: 3 }).defaultNow().notNull(),
  },
  (table) => ({
    // Standard indexes for filtering
    communityIdx: index('places_community_id_idx').on(table.communityId),
    // Bbox/near prefilter: community first, then the coordinate range (#192 S22)
    communityCoordinatesIdx: index('places_community_coordinates_idx').on(
      table.communityId,
      table.latitude,
      table.longitude
    ),
    // Index for photo URL queries (for media management)
    photoUrlIdx: index('places_photo_url_idx').on(table.photoUrl),
    // Parent key for composite tenant FKs from stories/story_places (#186)
    communityIdIdUnique: unique('places_community_id_id_unique').on(
      table.communityId,
      table.id
    ),
  })
);

export const placesSqlite = sqliteTable(
  'places',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    name: sqliteText('name').notNull(),
    description: sqliteText('description'),
    descriptionPlain: sqliteText('description_plain'),
    communityId: integer('community_id')
      .notNull()
      .references(() => communitiesSqlite.id),
    latitude: real('latitude'),
    longitude: real('longitude'),
    typeOfPlace: sqliteText('type_of_place'),
    region: sqliteText('region'),
    mediaUrls: sqliteText('media_urls', { mode: 'json' })
      .$type<string[]>()
      .default([]),
    // Direct file URL column for dual-read capability (Issue #89)
    photoUrl: sqliteText('photo_url'),
    culturalSignificance: sqliteText('cultural_significance'),
    isRestricted: integer('is_restricted', { mode: 'boolean' })
      .notNull()
      .default(false),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => ({
    // Standard indexes for filtering
    communityIdx: sqliteIndex('places_community_id_idx').on(table.communityId),
    // Bbox/near prefilter: community first, then the coordinate range (#192 S22)
    communityCoordinatesIdx: sqliteIndex('places_community_coordinates_idx').on(
      table.communityId,
      table.latitude,
      table.longitude
    ),
    // Index for photo URL queries (for media management)
    photoUrlIdx: sqliteIndex('places_photo_url_idx').on(table.photoUrl),
    // Parent key for composite tenant FKs from stories/story_places (#186)
    communityIdIdUnique: uniqueIndex('places_community_id_id_unique').on(
      table.communityId,
      table.id
    ),
  })
);

// Dynamic table selection based on database type (for runtime use)
// Note: This function imports getConfig at runtime to avoid circular dependencies during migration
export async function getPlacesTable() {
  // Dynamic import to avoid issues with Drizzle Kit during migration generation
  const { getConfig } = await import('../../shared/config/index.js');
  const config = getConfig();
  const isPostgres =
    config.database.url.startsWith('postgresql://') ||
    config.database.url.startsWith('postgres://');

  return isPostgres ? placesPg : placesSqlite;
}

// Relations - Places belong to one community
export const placesRelations = relations(placesPg, ({ one }) => ({
  community: one(communitiesPg, {
    fields: [placesPg.communityId],
    references: [communitiesPg.id],
  }),
}));

// SQLite relations (same structure)
export const placesSqliteRelations = relations(placesSqlite, ({ one }) => ({
  community: one(communitiesSqlite, {
    fields: [placesSqlite.communityId],
    references: [communitiesSqlite.id],
  }),
}));

// Zod schemas for validation - using PostgreSQL table as base for consistency
export const insertPlaceSchema = createInsertSchema(placesPg, {
  name: z.string().min(1, 'Name is required').max(200, 'Name too long'),
  description: z.string().max(2000, 'Description too long').optional(),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  region: z.string().max(100).optional(),
  mediaUrls: z.array(z.string().url()).default([]),
  culturalSignificance: z.string().max(1000).optional(),
  isRestricted: z.boolean().default(false),
  communityId: z.number().int().positive('Community ID must be positive'),
});

export const selectPlaceSchema = createSelectSchema(placesPg);

// TypeScript types - Use SQLite for consistency with current deployment
export type Place = typeof placesSqlite.$inferSelect;
export type NewPlace = typeof placesSqlite.$inferInsert;

// Additional validation schemas for specific use cases
export const createPlaceSchema = insertPlaceSchema.omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const updatePlaceSchema = insertPlaceSchema
  .extend({
    mediaUrls: insertPlaceSchema.shape.mediaUrls.removeDefault(),
    isRestricted: insertPlaceSchema.shape.isRestricted.removeDefault(),
  })
  .partial()
  .omit({
    id: true,
    createdAt: true,
    communityId: true, // Don't allow changing community
  });

// Export table variants for migration generation
// The default export uses PostgreSQL table for Drizzle Kit
export const places = placesPg;

// Re-export SpatialUtils for backward compatibility with tests
export { SpatialUtils };

// Add validateCoordinates function for backward compatibility
export const validateCoordinates = (lat: number, lng: number): boolean => {
  return SpatialUtils.validateCoordinates(lat, lng);
};
