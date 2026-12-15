import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { sql } from 'drizzle-orm';
import { filesSqlite, usersSqlite } from '../../src/db/schema/index.js';
import { FileRepository } from '../../src/repositories/file.repository.js';
import { loadConfig } from '../../src/shared/config/index.js';
import { hashPassword } from '../../src/services/password.service.js';
import { createTestApp } from '../helpers/api-client.js';
import {
  TestDataFactory,
  testDb,
  type TestDatabase,
} from '../helpers/database.js';
import { extractSignedSessionCookie } from '../helpers/session-cookie.js';
import { TEST_PASSWORD } from '../constants/field-kit-test-constants.js';

describe('field-kit file sovereignty', () => {
  let app: FastifyInstance;
  let db: TestDatabase;
  let uploadDir: string;
  let originalNodeEnv: string | undefined;
  let originalUploadDir: string | undefined;
  let originalDatabaseUrl: string | undefined;
  let originalJwtSecret: string | undefined;
  let originalSessionSecret: string | undefined;

  beforeAll(async () => {
    originalNodeEnv = process.env.NODE_ENV;
    originalUploadDir = process.env.UPLOAD_DIR;
    originalDatabaseUrl = process.env.DATABASE_URL;
    originalJwtSecret = process.env.JWT_SECRET;
    originalSessionSecret = process.env.SESSION_SECRET;

    uploadDir = join(process.cwd(), 'test-uploads-field-kit-sovereignty');
    await mkdir(uploadDir, { recursive: true });

    process.env.NODE_ENV = 'field-kit';
    process.env.UPLOAD_DIR = uploadDir;
    process.env.DATABASE_URL = './field-kit-sovereignty-test.db';
    // Non-development profiles require explicit secrets (#175); fixed
    // test-only values, restored after the suite.
    process.env.JWT_SECRET =
      'fixture-field-kit-jwt-secret-at-least-32-characters';
    process.env.SESSION_SECRET =
      'fixture-field-kit-session-at-least-32-characters';
    const fieldKitConfig = loadConfig(true, true);
    expect(fieldKitConfig.environment).toBe('field-kit');
    expect(fieldKitConfig.fileUpload.uploadDir).toBe(uploadDir);

    db = await testDb.setup();
    app = await createTestApp(db);
  });

  afterAll(async () => {
    if (app) await app.close();
    await testDb.clearData();
    await testDb.teardown();
    await rm(uploadDir, { recursive: true, force: true });

    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalUploadDir === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = originalUploadDir;
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
    if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwtSecret;
    if (originalSessionSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = originalSessionSecret;
    loadConfig(true, true);
  });

  it('streams only to the file owning community in field-kit mode', async () => {
    const fixtures = await testDb.seedTestData();
    const communityA = fixtures.communities[0];
    const communityB = fixtures.communities[1];

    const passwordHash = await hashPassword(TEST_PASSWORD);
    const [communityAUser] = await db
      .insert(usersSqlite)
      .values(
        TestDataFactory.createUser(communityA.id, {
          email: 'field-kit-a@example.test',
          passwordHash,
          role: 'viewer',
          isActive: true,
        })
      )
      .returning();
    const [communityBUser] = await db
      .insert(usersSqlite)
      .values(
        TestDataFactory.createUser(communityB.id, {
          email: 'field-kit-b@example.test',
          passwordHash,
          role: 'viewer',
          isActive: true,
        })
      )
      .returning();

    const communityBFilePath = `community-${communityB.id}/images/${randomUUID()}.txt`;
    const fullPath = join(uploadDir, communityBFilePath);
    await mkdir(join(uploadDir, `community-${communityB.id}`, 'images'), {
      recursive: true,
    });
    await writeFile(fullPath, 'community B protected file', 'utf8');

    await db.insert(filesSqlite).values({
      id: randomUUID(),
      filename: 'protected.txt',
      originalName: 'protected.txt',
      path: communityBFilePath,
      url: `/api/v1/files/uploads/${communityBFilePath}`,
      mimeType: 'text/plain',
      size: Buffer.byteLength('community B protected file'),
      communityId: communityB.id,
      uploadedBy: communityBUser.id,
      isActive: true,
    });

    const persistedFile = await new FileRepository(db).findByPath(
      communityBFilePath,
      communityB.id
    );
    expect(persistedFile).toMatchObject({
      path: communityBFilePath,
      communityId: communityB.id,
      isActive: true,
    });

    const communityALogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: communityAUser.email,
        password: TEST_PASSWORD,
        communityId: communityA.id,
      },
    });
    expect(communityALogin.statusCode).toBe(200);
    const communityACookie = extractSignedSessionCookie(
      communityALogin.headers['set-cookie']
    );

    const communityBLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: communityBUser.email,
        password: TEST_PASSWORD,
        communityId: communityB.id,
      },
    });
    expect(communityBLogin.statusCode).toBe(200);
    const communityBCookie = extractSignedSessionCookie(
      communityBLogin.headers['set-cookie']
    );

    const ownerResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/files/uploads/${communityBFilePath}`,
      headers: { cookie: communityBCookie },
    });
    expect(ownerResponse.statusCode, ownerResponse.body).toBe(200);
    expect(ownerResponse.body).toBe('community B protected file');

    const foreignResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/files/uploads/${communityBFilePath}`,
      headers: { cookie: communityACookie },
    });
    expect(foreignResponse.statusCode).toBe(404);
    expect(foreignResponse.json()).toEqual({
      error: 'File not found',
      statusCode: 404,
    });
    expect(foreignResponse.body).not.toContain('community B protected file');

    // Fetch-by-path applies the same restriction gate as getFile (#192
    // review): a stored JSON null (the SQLite/D1 text 'null', which the
    // JSON-mode column decodes to JS null like SQL NULL) stays held even
    // for the owning community, while an empty restrictions object —
    // like SQL NULL above — streams.
    const restrictedCases = [
      {
        restrictionsText: 'null',
        body: 'json null protected file',
        status: 404,
      },
      { restrictionsText: '{}', body: 'empty restriction file', status: 200 },
    ];
    for (const restrictedCase of restrictedCases) {
      const restrictedPath = `community-${communityB.id}/images/${randomUUID()}.txt`;
      await writeFile(
        join(uploadDir, restrictedPath),
        restrictedCase.body,
        'utf8'
      );
      const restrictedId = randomUUID();
      await db
        .insert(filesSqlite)
        .values({
          id: restrictedId,
          filename: 'restricted.txt',
          originalName: 'restricted.txt',
          path: restrictedPath,
          url: `/api/v1/files/uploads/${restrictedPath}`,
          mimeType: 'text/plain',
          size: Buffer.byteLength(restrictedCase.body),
          communityId: communityB.id,
          uploadedBy: communityBUser.id,
          isActive: true,
        })
        .returning();
      await db.run(sql`
        UPDATE files
        SET cultural_restrictions = ${restrictedCase.restrictionsText}
        WHERE id = ${restrictedId}
      `);

      const restrictedResponse = await app.inject({
        method: 'GET',
        url: `/api/v1/files/uploads/${restrictedPath}`,
        headers: { cookie: communityBCookie },
      });
      expect(restrictedResponse.statusCode, restrictedResponse.body).toBe(
        restrictedCase.status
      );
      if (restrictedCase.status === 200) {
        expect(restrictedResponse.body).toBe(restrictedCase.body);
      } else {
        expect(restrictedResponse.body).not.toContain(restrictedCase.body);
      }
    }
  });
});
