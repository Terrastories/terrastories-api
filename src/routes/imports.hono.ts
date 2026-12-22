/**
 * Canonical Hono route handlers for Slice 12 bounded CSV imports (§4, §6.9, §8):
 * - POST /v2/imports/preview
 *   Media is staged ahead of the request with `POST /v2/media` (or the direct
 *   upload flow) and referenced through the `mediaFileIds` form field (#282).
 * - GET /v2/imports
 * - GET /v2/imports/:id
 * - POST /v2/imports/:id/commit
 * - DELETE /v2/imports/:id
 */
import type { Context, Hono } from 'hono';
import { actorOf } from './community-writes.hono.js';
import type { FoundationStorage } from '../services/hono-foundation.service.js';
import type { MediaCleanupCoordinator } from '../services/media-cleanup.service.js';
import { ImportsRepository } from '../repositories/imports.repository.js';
import {
  ImportsService,
  type ImportServiceResult,
} from '../services/imports.service.js';
import type { WorkersPlan } from '../config/v2-runtime.js';

export interface ImportRoutesOptions {
  repository: ImportsRepository;
  storage: FoundationStorage;
  cleanup: MediaCleanupCoordinator;
  now?: () => Date;
  enforceD1Budget?: boolean;
  workersPlan?: WorkersPlan;
  /** Workers runtime: preview rejects multipart media parts (#282). */
  isWorkers?: boolean;
}

function respondImportResult<T>(c: Context, result: ImportServiceResult<T>) {
  if (result.status === 503) c.header('Retry-After', '5');
  return c.json(result.body, result.status);
}

export function registerImportRoutes(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: Hono<any>,
  options: ImportRoutesOptions
): void {
  const service = new ImportsService(
    options.repository,
    options.storage,
    options.cleanup,
    {
      now: options.now,
      enforceD1Budget: options.enforceD1Budget,
      workersPlan: options.workersPlan,
      isWorkers: options.isWorkers,
    }
  );

  app.post('/v2/imports/preview', async (c) => {
    const result = await service.previewImport({
      actor: actorOf(c),
      contentTypeHeader: c.req.header('Content-Type'),
      contentLengthHeader: c.req.header('Content-Length'),
      body: c.req.raw.body,
    });
    return respondImportResult(c, result);
  });

  app.get('/v2/imports', async (c) => {
    const result = await service.listImports(actorOf(c), c.req.queries());
    return respondImportResult(c, result);
  });

  app.get('/v2/imports/:id', async (c) => {
    const result = await service.getImport(actorOf(c), c.req.param('id'));
    return respondImportResult(c, result);
  });

  app.post('/v2/imports/:id/commit', async (c) => {
    const result = await service.commitImport(actorOf(c), c.req.param('id'));
    return respondImportResult(c, result);
  });

  app.delete('/v2/imports/:id', async (c) => {
    const result = await service.discardImport(actorOf(c), c.req.param('id'));
    return respondImportResult(c, result);
  });
}
