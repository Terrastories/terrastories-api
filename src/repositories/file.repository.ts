/**
 * File Repository
 *
 * Database operations for file management with community scoping.
 * Handles CRUD operations while enforcing multi-tenant data isolation
 * for Indigenous community data sovereignty.
 *
 * Features:
 * - Community-scoped operations for data sovereignty
 * - File type filtering and search capabilities
 * - Multi-database compatibility (PostgreSQL/SQLite)
 * - Comprehensive error handling
 * - Pagination and filtering support
 * - Cultural restrictions management
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import {
  eq,
  and,
  getTableColumns,
  like,
  desc,
  asc,
  count,
  or,
  sql,
  inArray,
  isNull,
} from 'drizzle-orm';
import {
  type File,
  type NewFile,
  type UpdateFile,
  type CulturalRestrictions,
} from '../db/schema/files.js';
import {
  containsInsensitive,
  dialectOf,
  tablesFor,
  textOrder,
  type Dialect,
  type DialectTables,
} from '../db/dialect.js';
import type { Database } from '../db/index.js';
import { parseJsonColumn } from '../shared/utils/canonical-json.js';
import {
  culturalRestrictionsPresence,
  storedCulturalRestrictionsPresent,
} from './public-visibility.js';

/**
 * A file row plus whether a cultural-restrictions value is stored at all
 * (SQL-level), which the decoded column alone cannot say: a stored JSON
 * null decodes to JS `null`, exactly like SQL NULL. See
 * `culturalRestrictionsPresence` in public-visibility.ts.
 */
export type FileWithRestrictionPresence = File & {
  hasStoredCulturalRestrictions: boolean;
};

/**
 * Defence in depth: the files JSON columns are tolerant custom types whose
 * driver mapping returns non-JSON text as the raw string (see
 * src/db/schema/files.ts), so a corrupt stored value no longer throws here
 * and the tolerant helper decides. If a driver mapping ever does throw a
 * JSON decode error, that is a corrupt stored restriction, not a database
 * outage: report it as "no such file" so security gates fail closed exactly
 * as they do for the PostgreSQL shape migration 0021 leaves stored.
 */
function isJsonDecodeError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    if (current instanceof SyntaxError) return true;
    const { message, cause, name } = current as {
      message?: unknown;
      cause?: unknown;
      name?: unknown;
    };
    if (name === 'SyntaxError') return true;
    if (
      typeof message === 'string' &&
      /not valid JSON|invalid JSON|Failed to parse JSON|JSON\.parse|Unexpected (token|end of JSON input)/i.test(
        message
      )
    ) {
      return true;
    }
    current = cause;
  }
  return false;
}

/**
 * Options for listing files with filtering and pagination
 */
export interface FileListOptions {
  page?: number;
  limit?: number;
  search?: string; // Search in filename or original name
  mimeTypeFilter?: string[]; // Filter by MIME types
  communityId?: number; // Community scoping (required for data sovereignty)
  uploadedBy?: number; // Filter by uploader
  dateRange?: {
    start: Date;
    end: Date;
  };
  /** @deprecated Ignored compatibility input. Elder-only policy is DROP in SPEC-V2 §11. */
  culturalRestrictions?: {
    elderOnly?: boolean;
    public?: boolean;
  };
  orderBy?: 'createdAt' | 'updatedAt' | 'filename' | 'size' | 'originalName';
  orderDirection?: 'asc' | 'desc';
  includeInactive?: boolean; // Include soft-deleted files
}

/**
 * Paginated result structure
 */
export interface PaginatedResult<T> {
  data: T[];
  meta: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasNextPage: boolean;
    hasPreviousPage: boolean;
  };
}

/**
 * File usage statistics
 */
export interface FileUsageStats {
  totalFiles: number;
  totalSize: number;
  filesByType: Record<string, number>;
  averageFileSize: number;
  communityUsage: {
    communityId: number;
    fileCount: number;
    totalSize: number;
  }[];
}

/**
 * File Repository class for database operations
 */
export class FileRepository {
  private readonly dialect: Dialect;
  private readonly tables: DialectTables;

  constructor(private readonly db: Database) {
    this.dialect = dialectOf(db);
    this.tables = tablesFor(db);
  }

  /**
   * Create a new file record
   */
  async create(
    fileData: Omit<NewFile, 'id' | 'createdAt' | 'updatedAt'>
  ): Promise<File> {
    const filesTable = this.tables.files;

    const now = new Date();
    const newFile: NewFile = {
      ...fileData,
      createdAt: now,
      updatedAt: now,
    };

    try {
      const result = await (this.db as any)
        .insert(filesTable)
        .values(newFile)
        .returning();

      return result[0] as File;
    } catch (error) {
      if (error instanceof Error) {
        // Handle specific database errors
        if (error.message.includes('FOREIGN KEY constraint failed')) {
          throw new Error('Invalid community or user reference');
        }
        if (error.message.includes('UNIQUE constraint failed')) {
          throw new Error('File with this path already exists');
        }
      }
      throw new Error(`Failed to create file: ${error}`);
    }
  }

  /**
   * Find file by ID with community scoping
   */
  async findById(
    id: string,
    communityId?: number
  ): Promise<FileWithRestrictionPresence | null> {
    const filesTable = this.tables.files;

    try {
      const conditions = [eq(filesTable.id, id)];

      // Add community scoping for data sovereignty
      if (communityId !== undefined) {
        conditions.push(eq(filesTable.communityId, communityId));
      }

      const result = await (this.db as any)
        .select({
          ...getTableColumns(filesTable),
          hasStoredCulturalRestrictions:
            culturalRestrictionsPresence(filesTable),
        })
        .from(filesTable)
        .where(and(...conditions))
        .limit(1);

      const [file] = result;
      if (!file) return null;

      return {
        ...(file as File),
        hasStoredCulturalRestrictions: storedCulturalRestrictionsPresent(
          file.hasStoredCulturalRestrictions,
          file.culturalRestrictions
        ),
      } as FileWithRestrictionPresence;
    } catch (error) {
      if (isJsonDecodeError(error)) return null;
      throw new Error(`Failed to find file: ${error}`);
    }
  }

  /**
   * Find files by community with pagination and filtering
   */
  async findByCommunity(
    communityId: number,
    options: FileListOptions = {}
  ): Promise<PaginatedResult<File>> {
    const filesTable = this.tables.files;

    const {
      page = 1,
      limit = 20,
      search,
      mimeTypeFilter,
      uploadedBy,
      dateRange,
      orderBy = 'createdAt',
      orderDirection = 'desc',
      includeInactive = false,
    } = options;

    try {
      // Build WHERE conditions
      const conditions = [eq(filesTable.communityId, communityId)];

      // Add active filter unless explicitly including inactive files
      if (!includeInactive) {
        conditions.push(eq(filesTable.isActive, true));
      }

      // Search filter
      if (search) {
        conditions.push(
          or(
            containsInsensitive(this.dialect, filesTable.filename, search),
            containsInsensitive(this.dialect, filesTable.originalName, search)
          )!
        );
      }

      // MIME type filter
      if (mimeTypeFilter && mimeTypeFilter.length > 0) {
        conditions.push(inArray(filesTable.mimeType, mimeTypeFilter));
      }

      // Uploader filter
      if (uploadedBy) {
        conditions.push(eq(filesTable.uploadedBy, uploadedBy));
      }

      // Date range filter
      if (dateRange) {
        conditions.push(
          and(
            sql`${filesTable.createdAt} >= ${dateRange.start}`,
            sql`${filesTable.createdAt} <= ${dateRange.end}`
          )!
        );
      }

      // Hold legacy/unknown restrictions before both counting and pagination.
      // Only absent or explicitly empty metadata establishes unrestricted access.
      const unrestrictedMetadata = [
        isNull(filesTable.culturalRestrictions),
        sql`${filesTable.culturalRestrictions} = ${'{}'}`,
      ];
      // A row the V1 file service wrote holds its pre-encoded value on
      // PostgreSQL as a jsonb STRING whose text is "{}": the same empty
      // metadata, until migration 0021_files_jsonb_normalise converts it
      // (and afterwards for anything a still-running V1 writer adds).
      // On SQLite/D1 the same pre-encoding is the double-encoded text
      // '"{}"', which getFile likewise decodes to the empty object — the
      // list gate admits it too, instead of excluding a file getFile serves.
      // The bound text is therefore the same on both dialects. Stored
      // evidence is never rewritten by a read.
      unrestrictedMetadata.push(
        sql`${filesTable.culturalRestrictions} = ${JSON.stringify('{}')}`
      );
      conditions.push(or(...unrestrictedMetadata)!);

      // Build ORDER BY clause
      const isTextColumn = orderBy === 'filename' || orderBy === 'originalName';
      const orderClause = isTextColumn
        ? textOrder(this.dialect, filesTable[orderBy], orderDirection)
        : orderDirection === 'desc'
          ? desc(filesTable[orderBy])
          : asc(filesTable[orderBy]);
      const idTiebreak =
        orderDirection === 'desc' ? desc(filesTable.id) : asc(filesTable.id);

      // Calculate offset
      const offset = (page - 1) * limit;

      // Execute query with pagination
      const [files, totalCountResult] = await Promise.all([
        (this.db as any)
          .select()
          .from(filesTable)
          .where(and(...conditions))
          .orderBy(orderClause, idTiebreak)
          .limit(limit)
          .offset(offset),
        (this.db as any)
          .select({ count: count() })
          .from(filesTable)
          .where(and(...conditions)),
      ]);

      const total = totalCountResult[0]?.count || 0;
      const totalPages = Math.ceil(total / limit);

      return {
        data: files as File[],
        meta: {
          page,
          limit,
          total,
          totalPages,
          hasNextPage: page < totalPages,
          hasPreviousPage: page > 1,
        },
      };
    } catch (error) {
      throw new Error(`Failed to find files by community: ${error}`);
    }
  }

  /**
   * Update file record
   */
  async update(
    id: string,
    updates: Partial<UpdateFile>,
    communityId?: number
  ): Promise<File> {
    const filesTable = this.tables.files;

    try {
      const conditions = [eq(filesTable.id, id)];

      // Add community scoping for data sovereignty
      if (communityId !== undefined) {
        conditions.push(eq(filesTable.communityId, communityId));
      }

      const updateData = {
        ...updates,
        updatedAt: new Date(),
      };

      const result = await (this.db as any)
        .update(filesTable)
        .set(updateData)
        .where(and(...conditions))
        .returning();

      const [updatedFile] = result;

      if (!updatedFile) {
        throw new Error('File not found or access denied');
      }

      return updatedFile as File;
    } catch (error) {
      throw new Error(`Failed to update file: ${error}`);
    }
  }

  /**
   * Update cultural restrictions for a file
   */
  async updateCulturalRestrictions(
    id: string,
    restrictions: CulturalRestrictions,
    communityId: number
  ): Promise<File> {
    return this.update(id, { culturalRestrictions: restrictions }, communityId);
  }

  /**
   * Soft delete file (mark as inactive)
   */
  async softDelete(id: string, communityId?: number): Promise<boolean> {
    const filesTable = this.tables.files;

    try {
      const conditions = [eq(filesTable.id, id)];

      // Add community scoping for data sovereignty
      if (communityId !== undefined) {
        conditions.push(eq(filesTable.communityId, communityId));
      }

      const result = await (this.db as any)
        .update(filesTable)
        .set({
          isActive: false,
          updatedAt: new Date(),
        })
        .where(and(...conditions))
        .returning();

      const [deletedFile] = result;

      return !!deletedFile;
    } catch (error) {
      throw new Error(`Failed to soft delete file: ${error}`);
    }
  }

  /**
   * Hard delete file (permanent removal)
   */
  async delete(id: string, communityId?: number): Promise<boolean> {
    const filesTable = this.tables.files;

    try {
      const conditions = [eq(filesTable.id, id)];

      // Add community scoping for data sovereignty
      if (communityId !== undefined) {
        conditions.push(eq(filesTable.communityId, communityId));
      }

      // `.changes` exists only on SQLite driver results; returning() reports
      // deleted rows on both SQLite and PostgreSQL.
      const deleted = await (this.db as any)
        .delete(filesTable)
        .where(and(...conditions))
        .returning({ id: filesTable.id });

      return deleted.length > 0;
    } catch (error) {
      throw new Error(`Failed to delete file: ${error}`);
    }
  }

  /**
   * Get file usage statistics for a community
   */
  async getUsageStats(communityId: number): Promise<FileUsageStats> {
    const filesTable = this.tables.files;

    try {
      // Get total files and size
      const totalStatsResult = await (this.db as any)
        .select({
          totalFiles: count(),
          totalSize: sql<number>`SUM(${filesTable.size})`.as('totalSize'),
        })
        .from(filesTable)
        .where(
          and(
            eq(filesTable.communityId, communityId),
            eq(filesTable.isActive, true)
          )
        );

      const [totalStats] = totalStatsResult;

      // Get files by type
      const filesByType = await (this.db as any)
        .select({
          mimeType: filesTable.mimeType,
          count: count(),
        })
        .from(filesTable)
        .where(
          and(
            eq(filesTable.communityId, communityId),
            eq(filesTable.isActive, true)
          )
        )
        .groupBy(filesTable.mimeType);

      const filesByTypeRecord = filesByType.reduce(
        (
          acc: Record<string, number>,
          { mimeType, count }: { mimeType: string; count: number }
        ) => {
          acc[mimeType] = count;
          return acc;
        },
        {} as Record<string, number>
      );

      const averageFileSize =
        totalStats.totalFiles > 0
          ? Math.round(totalStats.totalSize / totalStats.totalFiles)
          : 0;

      return {
        totalFiles: totalStats.totalFiles,
        totalSize: totalStats.totalSize || 0,
        filesByType: filesByTypeRecord,
        averageFileSize,
        communityUsage: [
          {
            communityId,
            fileCount: totalStats.totalFiles,
            totalSize: totalStats.totalSize || 0,
          },
        ],
      };
    } catch (error) {
      throw new Error(`Failed to get usage stats: ${error}`);
    }
  }

  /**
   * Find files by MIME type pattern
   */
  async findByMimeType(
    mimeTypePattern: string,
    communityId?: number,
    limit: number = 100
  ): Promise<File[]> {
    const filesTable = this.tables.files;

    try {
      const conditions = [
        like(filesTable.mimeType, `${mimeTypePattern}%`),
        eq(filesTable.isActive, true),
      ];

      if (communityId !== undefined) {
        conditions.push(eq(filesTable.communityId, communityId));
      }

      const files = await (this.db as any)
        .select()
        .from(filesTable)
        .where(and(...conditions))
        .orderBy(desc(filesTable.createdAt), desc(filesTable.id))
        .limit(limit);

      return files as File[];
    } catch (error) {
      throw new Error(`Failed to find files by MIME type: ${error}`);
    }
  }

  /**
   * Check if file path already exists
   */
  async existsByPath(path: string, communityId?: number): Promise<boolean> {
    const filesTable = this.tables.files;

    try {
      const conditions = [eq(filesTable.path, path)];

      if (communityId !== undefined) {
        conditions.push(eq(filesTable.communityId, communityId));
      }

      const result = await (this.db as any)
        .select({ id: filesTable.id })
        .from(filesTable)
        .where(and(...conditions))
        .limit(1);

      const [existingFile] = result;

      return !!existingFile;
    } catch (error) {
      throw new Error(`Failed to check file path existence: ${error}`);
    }
  }

  /**
   * Get files that need cleanup (inactive files older than specified days)
   */
  async getFilesForCleanup(daysOld: number = 30): Promise<File[]> {
    const filesTable = this.tables.files;

    try {
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - daysOld);

      const files = await (this.db as any)
        .select()
        .from(filesTable)
        .where(
          and(
            eq(filesTable.isActive, false),
            sql`${filesTable.updatedAt} < ${cutoffDate}`
          )
        )
        .orderBy(asc(filesTable.updatedAt), asc(filesTable.id));

      return files as File[];
    } catch (error) {
      throw new Error(`Failed to get files for cleanup: ${error}`);
    }
  }

  /**
   * Validate file access for multiple files
   */
  async validateFileAccess(
    filePaths: string[],
    userId: number,
    communityId: number
  ): Promise<{ valid: boolean; reason?: string }> {
    try {
      const filesTable = this.tables.files;

      for (const filePath of filePaths) {
        const [file] = await (this.db as any)
          .select({
            culturalRestrictions: filesTable.culturalRestrictions,
            hasStoredCulturalRestrictions:
              culturalRestrictionsPresence(filesTable),
            uploadedBy: filesTable.uploadedBy,
          })
          .from(filesTable)
          .where(
            and(
              eq(filesTable.path, filePath),
              eq(filesTable.communityId, communityId),
              eq(filesTable.isActive, true)
            )
          )
          .limit(1);

        if (!file) {
          return {
            valid: false,
            reason: `File not found or access denied: ${filePath}`,
          };
        }

        // Check cultural restrictions. The column is JSON-mode on both
        // dialects, but a legacy row may still decode to a JSON string;
        // parseJsonColumn hands back the raw string when its text is not
        // JSON. An undecodable restriction is unknown metadata: fail closed
        // through the handler below, never treat it as unrestricted. The
        // SQL-level presence flag tells a stored JSON null (decoded null,
        // flag 1) from SQL NULL (decoded null, flag 0); an array is an
        // object to `typeof` but is not a restrictions object, so it fails
        // closed here too instead of slipping through the elderOnly check.
        if (
          storedCulturalRestrictionsPresent(
            file.hasStoredCulturalRestrictions,
            file.culturalRestrictions
          )
        ) {
          const restrictions: unknown = parseJsonColumn(
            file.culturalRestrictions
          );
          if (
            restrictions === null ||
            typeof restrictions !== 'object' ||
            Array.isArray(restrictions)
          ) {
            throw new Error(
              `Undecodable cultural restrictions for media file: ${filePath}`
            );
          }

          if (
            (restrictions as CulturalRestrictions).elderOnly &&
            userId !== file.uploadedBy
          ) {
            return {
              valid: false,
              reason: `Insufficient permissions to access elder-only media file: ${filePath}`,
            };
          }
        }
      }

      return { valid: true };
    } catch (error) {
      return {
        valid: false,
        reason: `Error validating file access: ${error}`,
      };
    }
  }

  /**
   * Find orphaned files that are no longer referenced
   */
  async findOrphanedFiles(): Promise<File[]> {
    // This is a simplified implementation
    // In a real system, this would check for files not referenced in any stories
    try {
      // For now, return empty array - in production this would have complex logic
      // to find files not referenced in story media_urls or other places
      return [];
    } catch (error) {
      throw new Error(`Failed to find orphaned files: ${error}`);
    }
  }

  /**
   * Find files by IDs
   */
  async findByIds(ids: string[], communityId?: number): Promise<File[]> {
    const filesTable = this.tables.files;

    try {
      const conditions = [inArray(filesTable.id, ids)];

      if (communityId !== undefined) {
        conditions.push(eq(filesTable.communityId, communityId));
      }

      const result = await (this.db as any)
        .select()
        .from(filesTable)
        .where(and(...conditions));

      return result as File[];
    } catch (error) {
      throw new Error(`Failed to find files by IDs: ${error}`);
    }
  }

  /**
   * Find file by path
   */
  async findByPath(
    path: string,
    communityId?: number
  ): Promise<FileWithRestrictionPresence | null> {
    const filesTable = this.tables.files;

    try {
      const conditions = [eq(filesTable.path, path)];

      if (communityId !== undefined) {
        conditions.push(eq(filesTable.communityId, communityId));
      }

      const result = await (this.db as any)
        .select({
          ...getTableColumns(filesTable),
          hasStoredCulturalRestrictions:
            culturalRestrictionsPresence(filesTable),
        })
        .from(filesTable)
        .where(and(...conditions))
        .limit(1);

      const [file] = result;
      if (!file) return null;

      return {
        ...(file as File),
        hasStoredCulturalRestrictions: storedCulturalRestrictionsPresent(
          file.hasStoredCulturalRestrictions,
          file.culturalRestrictions
        ),
      } as FileWithRestrictionPresence;
    } catch (error) {
      if (isJsonDecodeError(error)) return null;
      throw new Error(`Failed to find file by path: ${error}`);
    }
  }
}
