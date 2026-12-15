/**
 * File Upload Routes
 *
 * Handles file upload and management endpoints with comprehensive security,
 * community data sovereignty, and cultural protocol enforcement.
 *
 * Features:
 * - Multipart file upload with validation
 * - Secure file serving with access control
 * - Community-scoped file management
 * - Cultural restrictions support
 * - Comprehensive error handling and audit logging
 */

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createReadStream } from 'fs';
import { stat } from 'fs/promises';
import { join } from 'path';
import { z } from 'zod';
import { FileService } from '../services/file.service.js';
import { FileRepository } from '../repositories/file.repository.js';
import { getDb, type Database } from '../db/index.js';
import { getConfig } from '../shared/config/index.js';
import {
  requireAuth,
  requireCommunityAccess,
  type AuthenticatedRequest,
} from '../shared/middleware/auth.middleware.js';
import { parseJsonColumn } from '../shared/utils/canonical-json.js';
import { storedCulturalRestrictionsPresent } from '../repositories/public-visibility.js';

// Request validation schemas
const uploadQuerySchema = z.object({
  culturalRestrictions: z
    .string()
    .optional()
    .transform((str) => {
      if (!str) return undefined;
      try {
        return JSON.parse(str);
      } catch {
        throw new Error('Invalid cultural restrictions JSON');
      }
    }),
});

const fileParamsSchema = z.object({
  id: z.string().uuid('Invalid file ID'),
});

const listFilesQuerySchema = z.object({
  page: z.coerce.number().min(1).default(1),
  limit: z.coerce.number().min(1).max(100).default(20),
  type: z.enum(['image', 'audio', 'video']).optional(),
  search: z.string().optional(),
});

/**
 * Register file upload routes
 */
export async function fileRoutes(
  fastify: FastifyInstance,
  options?: { database?: Database }
) {
  // Initialize services - use provided database instance or default
  const db = options?.database || (await getDb());
  const config = getConfig();
  const fileRepository = new FileRepository(db);
  const fileService = new FileService(
    config.fileUpload.uploadDir,
    config.fileUpload,
    fileRepository
  );

  // System privilege never grants access to authenticated community media.
  fastify.addHook('preHandler', async (request, reply) => {
    const actor =
      (request as AuthenticatedRequest).user ||
      (request as AuthenticatedRequest).session?.user;
    if (actor?.role === 'super_admin') {
      return reply
        .code(403)
        .send({ error: 'Community file access denied', statusCode: 403 });
    }
  });

  // Set up audit logging
  if (config.fileUpload.enableAuditLogging) {
    fileService.setLogger((entry) => {
      fastify.log.info(entry, 'File operation audit log');
    });
  }

  /**
   * Upload file endpoint
   */
  fastify.post(
    '/upload',
    {
      preHandler: [
        requireAuth,
        requireCommunityAccess(),
        async (request, reply) => {
          const actor =
            (request as AuthenticatedRequest).user ||
            (request as AuthenticatedRequest).session?.user;
          if (!actor || !['admin', 'editor'].includes(actor.role)) {
            return reply.code(403).send({
              error: 'File upload requires an editor',
              statusCode: 403,
            });
          }
        },
      ],
      schema: {
        description:
          'Upload a file with community scoping and cultural restrictions for Indigenous storytelling',
        summary: 'Upload file',
        tags: ['Files'],
        consumes: ['multipart/form-data'],
        // Note: No body schema for multipart/form-data routes
        // The @fastify/multipart plugin handles file parsing via request.file()
        response: {
          201: {
            description: 'File uploaded successfully',
            type: 'object',
            properties: {
              data: {
                type: 'object',
                properties: {
                  id: { type: 'string', format: 'uuid' },
                  filename: { type: 'string' },
                  originalName: { type: 'string' },
                  url: { type: 'string' },
                  size: { type: 'number' },
                  mimeType: { type: 'string' },
                  communityId: { type: 'number' },
                  uploadedBy: { type: 'number' },
                  metadata: {
                    type: 'object',
                    additionalProperties: true,
                  },
                  culturalRestrictions: {
                    type: 'object',
                    additionalProperties: true,
                  },
                  createdAt: { type: 'string', format: 'date-time' },
                },
              },
            },
          },
          400: {
            description: 'Bad request - validation error',
            type: 'object',
            properties: {
              error: { type: 'string' },
              statusCode: { type: 'number' },
            },
          },
          403: {
            description: 'Community file operation forbidden',
            type: 'object',
            properties: {
              error: { type: 'string' },
              statusCode: { type: 'number' },
            },
          },
          401: {
            description: 'Unauthorized - authentication required',
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: { message: { type: 'string' } },
                required: ['message'],
              },
              statusCode: { type: 'number', const: 401 },
            },
          },
          413: {
            description: 'Payload too large - file size exceeded',
            type: 'object',
            properties: {
              error: { type: 'string' },
              statusCode: { type: 'number' },
            },
          },
          415: {
            description: 'Unsupported media type',
            type: 'object',
            properties: {
              error: { type: 'string' },
              statusCode: { type: 'number' },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const authRequest = request as AuthenticatedRequest;

      try {
        // Parse query parameters for cultural restrictions
        const query = uploadQuerySchema.parse(request.query);

        // Get multipart file
        const file = await request.file();
        if (!file) {
          return reply.status(400).send({
            error: 'No file provided',
            statusCode: 400,
          });
        }

        // Validate file size against configured limits
        const maxSize = fileService.getMaxSizeForMimeType(file.mimetype);

        // Upload file with community scoping
        if (!authRequest.session?.user) {
          return reply.status(401).send({
            error: { message: 'Authentication required' },
            statusCode: 401,
          });
        }

        const result = await fileService.uploadFile(file, {
          communityId: authRequest.session.user.communityId,
          uploadedBy: authRequest.session.user.id,
          maxSize,
          culturalRestrictions: query.culturalRestrictions,
        });

        return reply.status(201).send({
          data: result,
        });
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : 'Unknown error';

        // Handle specific error types
        if (
          errorMessage.includes('File size exceeds') ||
          (error instanceof Error &&
            'code' in error &&
            error.code === 'FST_REQ_FILE_TOO_LARGE')
        ) {
          return reply.status(413).send({
            error: errorMessage,
            statusCode: 413,
          });
        }

        if (
          errorMessage.includes('File type not allowed') ||
          errorMessage.includes('Invalid file type') ||
          errorMessage.includes('not allowed') ||
          errorMessage.includes('Could not detect file type')
        ) {
          return reply.status(415).send({
            error: errorMessage,
            statusCode: 415,
          });
        }

        fastify.log.error(error, 'File upload error');
        return reply.status(400).send({
          error: errorMessage,
          statusCode: 400,
        });
      }
    }
  );

  /**
   * Serve static files for field-kit mode (offline file paths)
   */
  fastify.get(
    '/uploads/*',
    {
      preHandler: [requireAuth],
      schema: {
        description: 'Serve static files for field-kit offline mode',
        summary: 'Get file content by path',
        tags: ['Files'],
        params: {
          type: 'object',
          properties: {
            '*': {
              type: 'string',
              description: 'File path',
            },
          },
        },
        response: {
          200: {
            description: 'File content',
            type: 'string',
            format: 'binary',
          },
          401: {
            description: 'Unauthorized - authentication required',
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: { message: { type: 'string' } },
                required: ['message'],
              },
              statusCode: { type: 'number', const: 401 },
            },
          },
          404: {
            description: 'File not found',
            type: 'object',
            properties: {
              error: { type: 'string' },
              statusCode: { type: 'number' },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const authRequest = request as AuthenticatedRequest;

      try {
        if (!authRequest.session?.user) {
          return reply.status(401).send({
            error: { message: 'Authentication required' },
            statusCode: 401,
          });
        }

        // Extract file path from URL
        const requestUrl = request.url;
        const pathMatch = requestUrl.match(/\/uploads\/(.+)$/);
        if (!pathMatch) {
          return reply.status(404).send({
            error: 'Invalid file path',
            statusCode: 404,
          });
        }

        const filePath = pathMatch[1];

        // Field-kit paths are still community content. Resolve the persisted
        // file record within the authenticated tenant before touching disk so a
        // guessed or previously observed path from another community cannot be
        // streamed directly.
        const ownedFile = await fileRepository.findByPath(
          filePath,
          authRequest.session.user.communityId
        );
        if (!ownedFile || !ownedFile.isActive) {
          return reply.status(404).send({
            error: 'File not found',
            statusCode: 404,
          });
        }

        // Same gate as FileService.getFile, reached by path: a stored
        // restriction has no implicit audience. Presence is SQL-level,
        // because a stored JSON null decodes to JS null like SQL NULL
        // (#192 review) — only SQL NULL or an empty restrictions object
        // streams here.
        if (
          storedCulturalRestrictionsPresent(
            ownedFile.hasStoredCulturalRestrictions,
            ownedFile.culturalRestrictions
          )
        ) {
          const restrictions: unknown = parseJsonColumn(
            ownedFile.culturalRestrictions
          );
          if (
            restrictions === null ||
            typeof restrictions !== 'object' ||
            Array.isArray(restrictions) ||
            Object.keys(restrictions).length > 0
          ) {
            return reply.status(404).send({
              error: 'File not found',
              statusCode: 404,
            });
          }
        }

        // Build full file path
        const fullPath = join(config.fileUpload.uploadDir, filePath);

        // Check if file exists on disk
        try {
          const stats = await stat(fullPath);
          if (!stats.isFile()) {
            throw new Error('Not a file');
          }
        } catch {
          return reply.status(404).send({
            error: 'File not found',
            statusCode: 404,
          });
        }

        // For field-kit mode, serve files directly without database lookup for performance
        // This is acceptable since field-kit runs in isolated, trusted environments
        const isFieldKitMode = config.environment === 'field-kit';

        if (isFieldKitMode) {
          // In field-kit mode, serve files directly for performance
          // Set appropriate headers for common file types
          const ext = filePath.split('.').pop()?.toLowerCase();
          let mimeType = 'application/octet-stream';

          if (ext === 'txt') mimeType = 'text/plain';
          else if (ext === 'jpg' || ext === 'jpeg') mimeType = 'image/jpeg';
          else if (ext === 'png') mimeType = 'image/png';
          else if (ext === 'mp3') mimeType = 'audio/mpeg';
          else if (ext === 'mp4') mimeType = 'video/mp4';

          reply.header('Content-Type', mimeType);
          reply.header('Cache-Control', 'public, max-age=31536000'); // 1 year cache

          // Stream file to response
          const stream = createReadStream(fullPath);
          return reply.send(stream);
        }

        // In non-field-kit modes, require proper database lookup
        return reply.status(404).send({
          error: 'File access method not supported in this environment',
          statusCode: 404,
        });
      } catch (error) {
        fastify.log.error(error, 'Static file serving error');
        return reply.status(500).send({
          error: 'Internal server error',
          statusCode: 500,
        });
      }
    }
  );

  /**
   * Serve file endpoint with access control
   */
  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        description: 'Serve file with access control and community scoping',
        summary: 'Get file content',
        tags: ['Files'],
        params: {
          type: 'object',
          properties: {
            id: {
              type: 'string',
              format: 'uuid',
              description: 'File ID',
            },
          },
          required: ['id'],
        },
        response: {
          200: {
            description: 'File content',
            type: 'string',
            format: 'binary',
          },
          401: {
            description: 'Unauthorized - authentication required',
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: { message: { type: 'string' } },
                required: ['message'],
              },
              statusCode: { type: 'number', const: 401 },
            },
          },
          403: {
            description: 'Forbidden - access denied',
            type: 'object',
            properties: {
              error: { type: 'string' },
              statusCode: { type: 'number' },
            },
          },
          404: {
            description: 'File not found',
            type: 'object',
            properties: {
              error: { type: 'string' },
              statusCode: { type: 'number' },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const authRequest = request as AuthenticatedRequest;
      const { id } = fileParamsSchema.parse(request.params);

      try {
        if (!authRequest.session?.user) {
          return reply.status(401).send({
            error: { message: 'Authentication required' },
            statusCode: 401,
          });
        }

        // Get file metadata with access control
        const fileData = await fileService.getFile(
          id,
          authRequest.session.user.id,
          authRequest.session.user.communityId,
          authRequest.session.user.role
        );

        // Build file path
        const filePath = join(config.fileUpload.uploadDir, fileData.path);

        // Check if file exists on disk
        try {
          const stats = await stat(filePath);
          if (!stats.isFile()) {
            throw new Error('Not a file');
          }
        } catch {
          return reply.status(404).send({
            error: 'File not found on disk',
            statusCode: 404,
          });
        }

        // Set appropriate headers
        reply.header('Content-Type', fileData.mimeType);
        reply.header('Content-Length', fileData.size);
        // Never render stored bytes inline (shared `files` table also holds
        // V2 pdf/docx/tiff/heic/user uploads): attachment + nosniff + sandbox.
        reply.header(
          'Content-Disposition',
          `attachment; filename="${fileData.originalName}"`
        );
        reply.header('X-Content-Type-Options', 'nosniff');
        reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
        reply.header('Cache-Control', 'public, max-age=31536000'); // 1 year cache

        // Stream file to response
        const stream = createReadStream(filePath);
        return reply.send(stream);
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : 'Unknown error';

        if (errorMessage.includes('File not found')) {
          return reply.status(404).send({
            error: errorMessage,
            statusCode: 404,
          });
        }

        if (
          errorMessage.includes('Access denied') ||
          errorMessage.includes('cannot access')
        ) {
          return reply.status(403).send({
            error: errorMessage,
            statusCode: 403,
          });
        }

        fastify.log.error(error, 'File serving error');
        return reply.status(500).send({
          error: 'Internal server error',
          statusCode: 500,
        });
      }
    }
  );

  /**
   * Get file metadata endpoint
   */
  fastify.get(
    '/:id/info',
    {
      preHandler: [requireAuth],
      schema: {
        description:
          'Get file metadata with access control and cultural restrictions',
        summary: 'Get file metadata',
        tags: ['Files'],
        params: {
          type: 'object',
          properties: {
            id: {
              type: 'string',
              format: 'uuid',
              description: 'File ID',
            },
          },
          required: ['id'],
        },
        response: {
          200: {
            description: 'File metadata with cultural context',
            type: 'object',
            properties: {
              data: {
                type: 'object',
                properties: {
                  id: { type: 'string', format: 'uuid' },
                  filename: { type: 'string' },
                  originalName: { type: 'string' },
                  url: { type: 'string' },
                  size: { type: 'number' },
                  mimeType: { type: 'string' },
                  communityId: { type: 'number' },
                  uploadedBy: { type: 'number' },
                  metadata: { type: 'object' },
                  culturalRestrictions: { type: 'object' },
                  createdAt: { type: 'string', format: 'date-time' },
                },
              },
            },
          },
          401: {
            description: 'Unauthorized - authentication required',
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: { message: { type: 'string' } },
                required: ['message'],
              },
              statusCode: { type: 'number', const: 401 },
            },
          },
          403: {
            description: 'Forbidden - access denied or cultural restrictions',
            type: 'object',
            properties: {
              error: { type: 'string' },
              statusCode: { type: 'number' },
            },
          },
          404: {
            description: 'File not found',
            type: 'object',
            properties: {
              error: { type: 'string' },
              statusCode: { type: 'number' },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const authRequest = request as AuthenticatedRequest;
      const { id } = fileParamsSchema.parse(request.params);

      try {
        if (!authRequest.session?.user) {
          return reply.status(401).send({
            error: { message: 'Authentication required' },
            statusCode: 401,
          });
        }

        const fileData = await fileService.getFile(
          id,
          authRequest.session.user.id,
          authRequest.session.user.communityId,
          authRequest.session.user.role
        );

        return reply.send({
          data: fileData,
        });
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : 'Unknown error';

        if (errorMessage.includes('File not found')) {
          return reply.status(404).send({
            error: errorMessage,
            statusCode: 404,
          });
        }

        if (
          errorMessage.includes('Access denied') ||
          errorMessage.includes('cannot access')
        ) {
          return reply.status(403).send({
            error: errorMessage,
            statusCode: 403,
          });
        }

        fastify.log.error(error, 'File info error');
        return reply.status(500).send({
          error: 'Internal server error',
          statusCode: 500,
        });
      }
    }
  );

  /**
   * Delete file endpoint
   */
  fastify.delete(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        description: 'Delete file with authorization and community scoping',
        summary: 'Delete file',
        tags: ['Files'],
        params: {
          type: 'object',
          properties: {
            id: {
              type: 'string',
              format: 'uuid',
              description: 'File ID',
            },
          },
          required: ['id'],
        },
        response: {
          204: {
            description: 'File deleted successfully',
            type: 'null',
          },
          401: {
            description: 'Unauthorized - authentication required',
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: { message: { type: 'string' } },
                required: ['message'],
              },
              statusCode: { type: 'number', const: 401 },
            },
          },
          403: {
            description:
              'Forbidden - insufficient permissions or not file owner',
            type: 'object',
            properties: {
              error: { type: 'string' },
              statusCode: { type: 'number' },
            },
          },
          404: {
            description: 'File not found',
            type: 'object',
            properties: {
              error: { type: 'string' },
              statusCode: { type: 'number' },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const authRequest = request as AuthenticatedRequest;
      const { id } = fileParamsSchema.parse(request.params);

      try {
        if (!authRequest.session?.user) {
          return reply.status(401).send({
            error: { message: 'Authentication required' },
            statusCode: 401,
          });
        }

        await fileService.deleteFile(
          id,
          authRequest.session.user.id,
          authRequest.session.user.communityId
        );

        return reply.status(204).send();
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : 'Unknown error';

        if (errorMessage.includes('File not found')) {
          return reply.status(404).send({
            error: errorMessage,
            statusCode: 404,
          });
        }

        if (
          errorMessage.includes('Access denied') ||
          errorMessage.includes('you can only delete')
        ) {
          return reply.status(403).send({
            error: errorMessage,
            statusCode: 403,
          });
        }

        fastify.log.error(error, 'File deletion error');
        return reply.status(500).send({
          error: 'Internal server error',
          statusCode: 500,
        });
      }
    }
  );

  /**
   * List files endpoint with pagination and filtering
   */
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        description:
          'List files with community scoping, pagination, and cultural filtering',
        summary: 'List community files',
        tags: ['Files'],
        querystring: {
          type: 'object',
          properties: {
            page: {
              type: 'integer',
              minimum: 1,
              default: 1,
              description: 'Page number',
            },
            limit: {
              type: 'integer',
              minimum: 1,
              maximum: 100,
              default: 20,
              description: 'Items per page',
            },
            type: {
              type: 'string',
              enum: ['image', 'audio', 'video'],
              description: 'Filter by file type',
            },
            search: {
              type: 'string',
              description: 'Search in filenames',
            },
          },
        },
        response: {
          200: {
            description:
              'Paginated list of community files with cultural context',
            type: 'object',
            properties: {
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string', format: 'uuid' },
                    filename: { type: 'string' },
                    originalName: { type: 'string' },
                    url: { type: 'string' },
                    size: { type: 'number' },
                    mimeType: { type: 'string' },
                    communityId: { type: 'number' },
                    uploadedBy: { type: 'number' },
                    createdAt: { type: 'string', format: 'date-time' },
                  },
                },
              },
              meta: {
                type: 'object',
                properties: {
                  page: { type: 'number' },
                  limit: { type: 'number' },
                  total: { type: 'number' },
                  totalPages: { type: 'number' },
                  hasNextPage: { type: 'boolean' },
                  hasPreviousPage: { type: 'boolean' },
                },
              },
            },
          },
          401: {
            description: 'Unauthorized - authentication required',
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: { message: { type: 'string' } },
                required: ['message'],
              },
              statusCode: { type: 'number', const: 401 },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const authRequest = request as AuthenticatedRequest;
      const query = listFilesQuerySchema.parse(request.query);

      try {
        if (!authRequest.session?.user) {
          return reply.status(401).send({
            error: { message: 'Authentication required' },
            statusCode: 401,
          });
        }

        const result = await fileService.listFiles(
          authRequest.session.user.communityId,
          authRequest.session.user.id,
          query
        );

        return reply.send(result);
      } catch (error) {
        fastify.log.error(error, 'File listing error');
        return reply.status(500).send({
          error: 'Internal server error',
          statusCode: 500,
        });
      }
    }
  );
}
