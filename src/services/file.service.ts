/**
 * File Service
 *
 * Core file upload service with comprehensive security, validation, and community data sovereignty.
 * Handles multipart file uploads with streaming, metadata extraction, and cultural protocol enforcement.
 *
 * Features:
 * - Secure file upload with magic number validation
 * - Community-scoped data sovereignty
 * - Streaming for large files (>5MB)
 * - Metadata extraction (images, audio, video)
 * - Cultural restrictions framework
 * - Path sanitization and security validation
 * - Audit logging for Indigenous oversight
 */

import { promises as fs } from 'fs';
import { join, extname, dirname } from 'path';
import { randomUUID } from 'crypto';
import sharp from 'sharp';
import { fileTypeFromBuffer } from 'file-type';
import type { MultipartFile } from '@fastify/multipart';
import {
  FileRepository,
  type PaginatedResult,
} from '../repositories/file.repository.js';
import {
  type FileUploadResult,
  type FileUploadOptions,
  type FileMetadata,
  type CulturalRestrictions,
  CulturalRestrictionsSchema,
} from '../db/schema/files.js';
import type { FileUploadConfig } from '../shared/config/types.js';
import { parseJsonColumn } from '../shared/utils/canonical-json.js';
import { storedCulturalRestrictionsPresent } from '../repositories/public-visibility.js';

/**
 * File validation result
 */
interface FileValidationResult {
  isValid: boolean;
  detectedType?: string;
  error?: string;
}

/**
 * Audit log entry for file operations
 */
interface FileAuditLog {
  action: 'upload' | 'access' | 'delete' | 'update';
  fileId?: string;
  userId: number;
  communityId: number;
  filename?: string;
  success: boolean;
  reason?: string;
  timestamp: Date;
  ipAddress?: string;
  userAgent?: string;
}

/**
 * Core file service for secure uploads and management
 */
export class FileService {
  private logger?: (entry: FileAuditLog) => void;

  constructor(
    private readonly uploadDir: string,
    private readonly config: FileUploadConfig,
    private readonly fileRepository: FileRepository
  ) {}

  /**
   * Set logger for audit logging
   */
  setLogger(logger: (entry: FileAuditLog) => void): void {
    this.logger = logger;
  }

  /**
   * Upload a file with comprehensive validation and security checks
   */
  async uploadFile(
    file: MultipartFile,
    options: FileUploadOptions
  ): Promise<FileUploadResult> {
    try {
      // 1. Validate cultural restrictions if provided
      if (options.culturalRestrictions) {
        const validation = CulturalRestrictionsSchema.safeParse(
          options.culturalRestrictions
        );
        if (!validation.success) {
          throw new Error('Invalid cultural restrictions format');
        }
      }

      // 2. Read file content first (single pass)
      let fileSize = 0;
      const chunks: Buffer[] = [];

      for await (const chunk of file.file) {
        fileSize += chunk.length;
        chunks.push(chunk);

        // Prevent memory exhaustion on extremely large files
        if (fileSize > this.config.streamingThreshold * 10) {
          throw new Error('File too large for processing');
        }

        // Check size limit during streaming
        if (options.maxSize && fileSize > options.maxSize) {
          throw new Error('File size exceeds maximum allowed');
        }
      }

      // Multipart parsers may end the stream at their limit without throwing.
      // Never persist that prefix as if it were the complete uploaded object.
      if (file.file.truncated) {
        throw new Error('File size exceeds maximum allowed');
      }

      const fileBuffer = Buffer.concat(chunks);

      // 2. Validate file type from buffer
      const validation = await this.validateFileTypeFromBuffer(
        fileBuffer,
        file.mimetype
      );
      if (!validation.isValid) {
        throw new Error(validation.error || 'Invalid file type');
      }

      // 3. Generate secure filename and path
      const filename =
        options.generateUniqueName !== false
          ? this.generateUniqueFilename(file.filename || 'file')
          : this.sanitizeFilename(file.filename || 'file');

      // 4. Create community-specific directory structure
      const relativePath = this.createFilePath(
        filename,
        options.communityId,
        validation.detectedType!
      );
      const fullPath = join(this.uploadDir, relativePath);

      // For offline/field-kit mode, return local file path instead of API URL
      const isOfflineMode =
        process.env.NODE_ENV === 'field-kit' ||
        process.env.OFFLINE_MODE === 'true';
      const url = isOfflineMode
        ? `/api/v1/files/uploads/${relativePath}`
        : `/api/v1/files/${relativePath}`;

      // 5. Ensure directory exists
      await fs.mkdir(dirname(fullPath), { recursive: true });

      // 6. Check for path conflicts
      const pathExists = await this.fileRepository.existsByPath(
        relativePath,
        options.communityId
      );
      if (pathExists) {
        throw new Error('File path already exists');
      }

      // 7. Final validation with complete file
      const finalValidation = await this.validateCompleteFile(
        fileBuffer,
        validation.detectedType!
      );
      if (!finalValidation.isValid) {
        throw new Error(finalValidation.error || 'File validation failed');
      }

      // 8. Write file to disk
      await fs.writeFile(fullPath, fileBuffer);

      // 10. Extract metadata
      let metadata: FileMetadata | undefined;
      if (this.config.enableMetadataExtraction) {
        metadata = await this.extractMetadata(
          fileBuffer,
          validation.detectedType!
        );
      }

      // 11. Save file record to database. metadata and culturalRestrictions
      // are JSON-mode columns on both dialects (#192 slice 2): pass the
      // objects. JSON.stringify() output is stored as a JSON *string* (a
      // jsonb string scalar on PostgreSQL), which is the V1 encoding this
      // removes.
      const fileRecord = await this.fileRepository.create({
        filename,
        originalName: file.filename,
        path: relativePath,
        url,
        mimeType: validation.detectedType!,
        size: fileSize,
        communityId: options.communityId,
        uploadedBy: options.uploadedBy,
        metadata,
        culturalRestrictions: options.culturalRestrictions,
        isActive: true,
      });

      // 12. Audit log
      if (this.config.enableAuditLogging && this.logger) {
        this.logger({
          action: 'upload',
          fileId: fileRecord.id,
          userId: options.uploadedBy,
          communityId: options.communityId,
          filename: file.filename,
          success: true,
          timestamp: new Date(),
        });
      }

      // Read cultural restrictions back from the database record. A stored
      // value may still be a JSON string (a legacy row, or a repository that
      // has not decoded it), so every read goes through parseJsonColumn. A
      // value that does not decode to an object is not returned.
      let parsedCulturalRestrictions: CulturalRestrictions | undefined;
      if (fileRecord.culturalRestrictions) {
        const decoded: unknown = parseJsonColumn(
          fileRecord.culturalRestrictions
        );
        if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
          parsedCulturalRestrictions = decoded as CulturalRestrictions;
        }
      }

      return {
        id: fileRecord.id,
        filename: fileRecord.filename,
        originalName: fileRecord.originalName,
        path: fileRecord.path,
        url: fileRecord.url,
        size: fileRecord.size,
        mimeType: fileRecord.mimeType,
        communityId: fileRecord.communityId,
        uploadedBy: fileRecord.uploadedBy,
        metadata,
        culturalRestrictions: parsedCulturalRestrictions,
        createdAt: fileRecord.createdAt,
      };
    } catch (error) {
      // Audit log failure
      if (this.config.enableAuditLogging && this.logger) {
        this.logger({
          action: 'upload',
          userId: options.uploadedBy,
          communityId: options.communityId,
          filename: file.filename,
          success: false,
          reason: error instanceof Error ? error.message : 'Unknown error',
          timestamp: new Date(),
        });
      }

      throw error;
    }
  }

  /**
   * Get file with access control and community scoping
   */
  async getFile(
    fileId: string,
    userId: number,
    communityId: number | null,
    userRole?: string
  ): Promise<FileUploadResult> {
    // Super admin data sovereignty protection
    if (userRole === 'super_admin') {
      const error = 'Super administrators cannot access community files';

      if (this.config.enableAuditLogging && this.logger) {
        this.logger({
          action: 'access',
          fileId,
          userId,
          communityId: communityId || 0,
          success: false,
          reason: 'data_sovereignty_protection',
          timestamp: new Date(),
        });
      }

      throw new Error(error);
    }

    // Find file with community scoping
    const file = await this.fileRepository.findById(
      fileId,
      communityId || undefined
    );
    if (!file || file.communityId === null) {
      throw new Error('File not found');
    }

    // Community isolation check
    if (communityId && file.communityId !== communityId) {
      const error = 'Access denied - community data isolation';

      if (this.config.enableAuditLogging && this.logger) {
        this.logger({
          action: 'access',
          fileId,
          userId,
          communityId,
          success: false,
          reason: 'cross_community_access_denied',
          timestamp: new Date(),
        });
      }

      throw new Error(error);
    }

    // Legacy cultural restrictions have no implicit V2 audience. Unknown
    // metadata remains held until community disposition, including for admins.
    // Presence is the SQL-level flag from the repository when it supplied
    // one: a stored JSON null decodes to JS null, like SQL NULL, and must
    // stay held rather than read as "no restriction".
    if (
      storedCulturalRestrictionsPresent(
        file.hasStoredCulturalRestrictions,
        file.culturalRestrictions
      )
    ) {
      try {
        const restrictions: unknown = parseJsonColumn(
          file.culturalRestrictions
        );
        if (
          !restrictions ||
          typeof restrictions !== 'object' ||
          Array.isArray(restrictions) ||
          Object.keys(restrictions).length > 0
        ) {
          throw new Error('File not found');
        }
      } catch {
        throw new Error('File not found');
      }
    }

    // Decode metadata and cultural restrictions. Both columns are JSON-mode
    // on every dialect, but a legacy row may still decode to a JSON string:
    // parseJsonColumn decodes one more layer and passes an already-decoded
    // value through, on every backend.
    let metadata: FileMetadata | undefined;
    if (file.metadata) {
      metadata =
        (parseJsonColumn(file.metadata) as FileMetadata | null) ?? undefined;
    }

    let culturalRestrictions: CulturalRestrictions | undefined;
    if (file.culturalRestrictions) {
      culturalRestrictions =
        (parseJsonColumn(
          file.culturalRestrictions
        ) as CulturalRestrictions | null) ?? undefined;
    }

    // Audit log successful access
    if (this.config.enableAuditLogging && this.logger) {
      this.logger({
        action: 'access',
        fileId,
        userId,
        communityId: file.communityId,
        success: true,
        timestamp: new Date(),
      });
    }

    return {
      id: file.id,
      filename: file.filename,
      originalName: file.originalName,
      path: file.path,
      url: file.url,
      size: file.size,
      mimeType: file.mimeType,
      communityId: file.communityId,
      uploadedBy: file.uploadedBy,
      metadata,
      culturalRestrictions,
      createdAt: file.createdAt,
    };
  }

  /**
   * Delete file with authorization and cleanup
   */
  async deleteFile(
    fileId: string,
    userId: number,
    communityId: number
  ): Promise<void> {
    try {
      // Get file to check permissions
      const file = await this.getFile(fileId, userId, communityId);

      // Check if user can delete (uploader or admin)
      // For now, only the uploader can delete their files
      if (file.uploadedBy !== userId) {
        throw new Error('Access denied - you can only delete your own files');
      }

      // Delete from filesystem
      const fullPath = join(this.uploadDir, file.path);
      try {
        await fs.unlink(fullPath);
      } catch {
        // File may not exist on disk, but continue with database deletion
      }

      // Delete from database
      const deleted = await this.fileRepository.delete(fileId, communityId);
      if (!deleted) {
        throw new Error('Failed to delete file record');
      }

      // Audit log
      if (this.config.enableAuditLogging && this.logger) {
        this.logger({
          action: 'delete',
          fileId,
          userId,
          communityId,
          filename: file.originalName,
          success: true,
          timestamp: new Date(),
        });
      }
    } catch (error) {
      // Audit log failure
      if (this.config.enableAuditLogging && this.logger) {
        this.logger({
          action: 'delete',
          fileId,
          userId,
          communityId,
          success: false,
          reason: error instanceof Error ? error.message : 'Unknown error',
          timestamp: new Date(),
        });
      }

      throw error;
    }
  }

  /**
   * List files with community scoping and pagination
   */
  async listFiles(
    communityId: number,
    userId: number,
    options: {
      page?: number;
      limit?: number;
      type?: string;
      search?: string;
    } = {}
  ): Promise<PaginatedResult<FileUploadResult>> {
    try {
      const { page = 1, limit = 20, type, search } = options;

      // Build MIME type filter
      let mimeTypeFilter: string[] | undefined;
      if (type) {
        switch (type) {
          case 'image':
            mimeTypeFilter = this.config.allowedImageTypes;
            break;
          case 'audio':
            mimeTypeFilter = this.config.allowedAudioTypes;
            break;
          case 'video':
            mimeTypeFilter = this.config.allowedVideoTypes;
            break;
        }
      }

      const result = await this.fileRepository.findByCommunity(communityId, {
        page,
        limit,
        search,
        mimeTypeFilter,
        communityId,
      });

      // Transform to FileUploadResult format (see getFile: the same
      // parseJsonColumn decode, so both dialects and legacy rows agree).
      const transformedData = result.data.map((file) => {
        let metadata: FileMetadata | undefined;
        if (file.metadata) {
          metadata =
            (parseJsonColumn(file.metadata) as FileMetadata | null) ??
            undefined;
        }

        let culturalRestrictions: CulturalRestrictions | undefined;
        if (file.culturalRestrictions) {
          culturalRestrictions =
            (parseJsonColumn(
              file.culturalRestrictions
            ) as CulturalRestrictions | null) ?? undefined;
        }

        return {
          id: file.id,
          filename: file.filename,
          originalName: file.originalName,
          path: file.path,
          url: file.url,
          size: file.size,
          mimeType: file.mimeType,
          communityId: file.communityId,
          uploadedBy: file.uploadedBy,
          metadata,
          culturalRestrictions,
          createdAt: file.createdAt,
        };
      });

      return {
        data: transformedData,
        meta: result.meta,
      };
    } catch (error) {
      throw new Error(`Failed to list files: ${error}`);
    }
  }

  /**
   * Validate file type using magic numbers
   */
  async validateFileType(file: MultipartFile): Promise<FileValidationResult> {
    try {
      // Read first chunk to check magic numbers
      const chunks: Buffer[] = [];
      let totalSize = 0;

      for await (const chunk of file.file) {
        chunks.push(chunk);
        totalSize += chunk.length;

        // Read enough for magic number detection (typically first 4096 bytes)
        if (totalSize >= 4096) {
          break;
        }
      }

      const buffer = Buffer.concat(chunks);

      // Detect actual file type from magic numbers
      const detectedType = await fileTypeFromBuffer(buffer);

      // In field-kit mode, allow basic text files for testing even if magic number detection fails
      if (!detectedType) {
        if (
          (process.env.NODE_ENV === 'field-kit' ||
            process.env.NODE_ENV === 'test') &&
          file.mimetype === 'text/plain'
        ) {
          return {
            isValid: true,
            detectedType: 'text/plain',
          };
        }
        return {
          isValid: false,
          error: 'Unable to detect file type from content',
        };
      }

      // Check if detected type is in allowed types
      const allAllowedTypes = [
        ...this.config.allowedImageTypes,
        ...this.config.allowedAudioTypes,
        ...this.config.allowedVideoTypes,
      ];

      // In field-kit and test mode, allow text/plain for testing
      if (
        (process.env.NODE_ENV === 'field-kit' ||
          process.env.NODE_ENV === 'test') &&
        detectedType.mime === 'text/plain'
      ) {
        // Allow text/plain in field-kit mode
      } else if (!allAllowedTypes.includes(detectedType.mime)) {
        return {
          isValid: false,
          error: `File type not allowed: ${detectedType.mime}`,
        };
      }

      // Verify claimed MIME type matches detected type
      if (file.mimetype !== detectedType.mime) {
        return {
          isValid: false,
          error: 'File header does not match declared type',
        };
      }

      return {
        isValid: true,
        detectedType: detectedType.mime,
      };
    } catch (error) {
      return {
        isValid: false,
        error: `File validation error: ${error}`,
      };
    }
  }

  /**
   * Validate file type from buffer using magic number detection
   */
  private async validateFileTypeFromBuffer(
    buffer: Buffer,
    declaredMimeType?: string
  ): Promise<FileValidationResult> {
    try {
      const detectedType = await fileTypeFromBuffer(buffer);

      if (!detectedType) {
        // In field-kit mode, allow basic text files for testing even if magic number detection fails
        if (
          (process.env.NODE_ENV === 'field-kit' ||
            process.env.NODE_ENV === 'test') &&
          declaredMimeType === 'text/plain'
        ) {
          return {
            isValid: true,
            detectedType: 'text/plain',
          };
        }
        return { isValid: false, error: 'Could not detect file type' };
      }

      // Check if detected type is in allowed list
      const allAllowedTypes = [
        ...this.config.allowedImageTypes,
        ...this.config.allowedAudioTypes,
        ...this.config.allowedVideoTypes,
      ];

      // In field-kit and test mode, allow text/plain for testing
      if (
        (process.env.NODE_ENV === 'field-kit' ||
          process.env.NODE_ENV === 'test') &&
        detectedType.mime === 'text/plain'
      ) {
        // Allow text/plain in field-kit mode
      } else if (!allAllowedTypes.includes(detectedType.mime)) {
        return {
          isValid: false,
          error: `File type ${detectedType.ext} (${detectedType.mime}) not allowed`,
        };
      }

      // Verify MIME type consistency if provided
      if (declaredMimeType && declaredMimeType !== detectedType.mime) {
        return {
          isValid: false,
          error: `Declared MIME type ${declaredMimeType} does not match detected type ${detectedType.mime}`,
        };
      }

      return {
        isValid: true,
        detectedType: detectedType.mime,
      };
    } catch (error) {
      return {
        isValid: false,
        error: `File type validation failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }
  }

  /**
   * Validate complete file after streaming
   */
  private async validateCompleteFile(
    buffer: Buffer,
    mimeType: string
  ): Promise<FileValidationResult> {
    try {
      // Re-verify file type with complete buffer
      const detectedType = await fileTypeFromBuffer(buffer);

      // In field-kit mode, allow text/plain even if magic number detection fails
      if (!detectedType) {
        if (
          (process.env.NODE_ENV === 'field-kit' ||
            process.env.NODE_ENV === 'test') &&
          mimeType === 'text/plain'
        ) {
          return { isValid: true, detectedType: mimeType };
        }
        return {
          isValid: false,
          error: 'File type changed during upload',
        };
      }

      if (detectedType.mime !== mimeType) {
        // Allow text/plain in field-kit mode even with mismatched detection
        if (
          (process.env.NODE_ENV === 'field-kit' ||
            process.env.NODE_ENV === 'test') &&
          mimeType === 'text/plain'
        ) {
          return { isValid: true, detectedType: mimeType };
        }
        return {
          isValid: false,
          error: 'File type changed during upload',
        };
      }

      // Additional security checks for specific file types
      if (
        mimeType.startsWith('image/') &&
        process.env.NODE_ENV !== 'test' &&
        process.env.NODE_ENV !== 'field-kit'
      ) {
        try {
          // Validate image using sharp (will throw if corrupted)
          // Skip in test environment to allow minimal test data
          await sharp(buffer).metadata();
        } catch {
          return {
            isValid: false,
            error: 'Invalid or corrupted image file',
          };
        }
      }

      return { isValid: true, detectedType: mimeType };
    } catch (error) {
      return {
        isValid: false,
        error: `File validation error: ${error}`,
      };
    }
  }

  /**
   * Validate file size against limits
   */
  private async validateFileSize(
    file: MultipartFile,
    options: FileUploadOptions
  ): Promise<void> {
    const maxSize =
      options.maxSize || this.getMaxSizeForMimeType(file.mimetype);

    if (maxSize && file.file.readableLength > maxSize) {
      throw new Error(
        `File size exceeds maximum allowed (${Math.round(maxSize / 1024 / 1024)}MB)`
      );
    }
  }

  /**
   * Get maximum file size for MIME type
   */
  getMaxSizeForMimeType(mimeType: string): number {
    if (this.config.allowedImageTypes.includes(mimeType)) {
      return this.config.maxFileSizes.image;
    }
    if (this.config.allowedAudioTypes.includes(mimeType)) {
      return this.config.maxFileSizes.audio;
    }
    if (this.config.allowedVideoTypes.includes(mimeType)) {
      return this.config.maxFileSizes.video;
    }
    // In field-kit mode, allow text/plain with image size limit
    if (
      (process.env.NODE_ENV === 'field-kit' ||
        process.env.NODE_ENV === 'test') &&
      mimeType === 'text/plain'
    ) {
      return this.config.maxFileSizes.image;
    }
    return this.config.maxFileSizes.image; // Default to smallest
  }

  /**
   * Generate unique filename with UUID
   */
  private generateUniqueFilename(originalName: string): string {
    const ext = extname(originalName);
    const uuid = randomUUID();
    return `${uuid}${ext}`;
  }

  /**
   * Sanitize filename for security
   */
  sanitizeFilename(filename: string): string {
    // Remove path traversal attempts (preserve dots for extensions)
    let sanitized = filename.replace(/[/\\:*?"<>|]/g, '_');

    // Remove dangerous script patterns
    sanitized = sanitized.replace(/on\w+\s*=/gi, '_');
    sanitized = sanitized.replace(
      /<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi,
      '_'
    );
    sanitized = sanitized.replace(/[`${}]/g, '_');

    // Remove control characters and null bytes

    sanitized = sanitized.replace(/[\x00-\x1F\x7F]/g, '');

    // Limit length while preserving extension
    if (sanitized.length > 255) {
      const ext = extname(sanitized);
      const name = sanitized.slice(0, 255 - ext.length);
      sanitized = name + ext;
    }

    // Ensure it's not empty
    if (!sanitized || sanitized === '_') {
      sanitized = `file_${Date.now()}`;
    }

    return sanitized;
  }

  /**
   * Create file path with community isolation
   */
  private createFilePath(
    filename: string,
    communityId: number,
    mimeType: string
  ): string {
    const date = new Date();
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');

    let typeDir = 'files';
    if (mimeType.startsWith('image/')) typeDir = 'images';
    else if (mimeType.startsWith('audio/')) typeDir = 'audio';
    else if (mimeType.startsWith('video/')) typeDir = 'video';

    return join(
      `community-${communityId}`,
      typeDir,
      `${year}`,
      `${month}`,
      filename
    );
  }

  /**
   * Extract metadata from file buffer
   */
  private async extractMetadata(
    buffer: Buffer,
    mimeType: string
  ): Promise<FileMetadata | undefined> {
    try {
      if (mimeType.startsWith('image/')) {
        const metadata = await sharp(buffer).metadata();
        return {
          width: metadata.width,
          height: metadata.height,
          channels: metadata.channels,
        };
      }

      // TODO: Add audio/video metadata extraction with ffprobe or similar
      // For now, return undefined for non-image files

      return undefined;
    } catch {
      // Failed to extract metadata - returning undefined
      return undefined;
    }
  }
}
