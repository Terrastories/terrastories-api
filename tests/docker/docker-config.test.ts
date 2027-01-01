import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execSync } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';

describe('Docker Configuration Tests', () => {
  const projectRoot = process.cwd();

  describe('Docker Files Exist', () => {
    it('should have Dockerfile', async () => {
      const dockerfilePath = path.join(projectRoot, 'Dockerfile');
      await expect(fs.access(dockerfilePath)).resolves.not.toThrow();
    });

    it('should have .dockerignore', async () => {
      const dockerignorePath = path.join(projectRoot, '.dockerignore');
      await expect(fs.access(dockerignorePath)).resolves.not.toThrow();
    });

    it('should have base docker-compose.yml', async () => {
      const composePath = path.join(projectRoot, 'docker-compose.yml');
      await expect(fs.access(composePath)).resolves.not.toThrow();
    });

    it('should have development override', async () => {
      const devComposePath = path.join(projectRoot, 'docker-compose.dev.yml');
      await expect(fs.access(devComposePath)).resolves.not.toThrow();
    });

    it('should have production override', async () => {
      const prodComposePath = path.join(projectRoot, 'docker-compose.prod.yml');
      await expect(fs.access(prodComposePath)).resolves.not.toThrow();
    });

    it('should have field-kit override', async () => {
      const fieldKitComposePath = path.join(
        projectRoot,
        'docker-compose.field-kit.yml'
      );
      await expect(fs.access(fieldKitComposePath)).resolves.not.toThrow();
    });
  });

  describe('Docker Build Context', () => {
    it('should exclude TypeScript incremental build metadata', async () => {
      const dockerignorePath = path.join(projectRoot, '.dockerignore');
      const content = await fs.readFile(dockerignorePath, 'utf-8');

      expect(content).toContain('*.tsbuildinfo');
    });
  });

  describe('Configuration Files Exist', () => {
    it('should have nginx production config', async () => {
      const nginxPath = path.join(projectRoot, 'config/nginx/nginx.conf');
      await expect(fs.access(nginxPath)).resolves.not.toThrow();
    });

    it('should have nginx field-kit config', async () => {
      const nginxFieldKitPath = path.join(
        projectRoot,
        'config/nginx/nginx.field-kit.conf'
      );
      await expect(fs.access(nginxFieldKitPath)).resolves.not.toThrow();
    });

    it('should have tileserver configs', async () => {
      const tileserverPath = path.join(
        projectRoot,
        'config/tileserver/config.json'
      );
      const fieldKitTileserverPath = path.join(
        projectRoot,
        'config/tileserver/config.field-kit.json'
      );

      await expect(fs.access(tileserverPath)).resolves.not.toThrow();
      await expect(fs.access(fieldKitTileserverPath)).resolves.not.toThrow();
    });

    it('should have database initialization script', async () => {
      const initDbPath = path.join(projectRoot, 'scripts/init-db.sql');
      await expect(fs.access(initDbPath)).resolves.not.toThrow();
    });

    it('should have backup scripts', async () => {
      const backupPath = path.join(projectRoot, 'scripts/backup.sh');
      const fieldKitBackupPath = path.join(
        projectRoot,
        'scripts/field-kit-backup.sh'
      );

      await expect(fs.access(backupPath)).resolves.not.toThrow();
      await expect(fs.access(fieldKitBackupPath)).resolves.not.toThrow();
    });
  });

  describe('Environment Variables', () => {
    it('should have comprehensive .env.example', async () => {
      const envExamplePath = path.join(projectRoot, '.env.example');
      const content = await fs.readFile(envExamplePath, 'utf-8');

      // Check for required environment variables (15+ as per requirements)
      const requiredVars = [
        'NODE_ENV',
        'PORT',
        'HOST',
        'BUILD_TARGET',
        'DATABASE_URL',
        'DATABASE_URL_PROD',
        'DATABASE_URL_TEST',
        'POSTGRES_PASSWORD',
        'JWT_SECRET',
        'SESSION_SECRET',
        'CORS_ORIGIN',
        'API_PREFIX',
        'LOG_LEVEL',
        'UPLOAD_DIR',
        'UPLOAD_MAX_FILE_SIZE',
        'UPLOAD_ALLOWED_TYPES',
        'OFFLINE_MODE',
        'TILE_SERVER_URL',
        'FIELD_KIT_MODE',
        'HEALTH_CHECK_ENDPOINT',
      ];

      requiredVars.forEach((variable) => {
        expect(content).toContain(variable);
      });

      // Verify we have at least 15 variables (requirement from issue)
      const variableCount = requiredVars.length;
      expect(variableCount).toBeGreaterThanOrEqual(15);
    });

    it('should have security warnings in .env.example', async () => {
      const envExamplePath = path.join(projectRoot, '.env.example');
      const content = await fs.readFile(envExamplePath, 'utf-8');

      expect(content).toContain('CHANGE IN PRODUCTION');
      expect(content).toContain('minimum-32-characters');
    });
  });

  describe('Docker Compose Validation', () => {
    const isDockerAvailable = () => {
      try {
        execSync('docker-compose --version', { stdio: 'pipe' });
        return true;
      } catch {
        return false;
      }
    };

    it('should validate base docker-compose.yml syntax', () => {
      if (!isDockerAvailable()) {
        console.log('Docker Compose not available, skipping syntax validation');
        return;
      }

      expect(() => {
        execSync('docker-compose -f docker-compose.yml config', {
          cwd: projectRoot,
          stdio: 'pipe',
        });
      }).not.toThrow();
    });

    it('should validate development override syntax', () => {
      if (!isDockerAvailable()) {
        console.log('Docker Compose not available, skipping syntax validation');
        return;
      }

      expect(() => {
        execSync(
          'docker-compose -f docker-compose.yml -f docker-compose.dev.yml config',
          {
            cwd: projectRoot,
            stdio: 'pipe',
          }
        );
      }).not.toThrow();
    });

    it('should validate production override syntax', () => {
      if (!isDockerAvailable()) {
        console.log('Docker Compose not available, skipping syntax validation');
        return;
      }

      expect(() => {
        execSync(
          'docker-compose -f docker-compose.yml -f docker-compose.prod.yml config',
          {
            cwd: projectRoot,
            stdio: 'pipe',
          }
        );
      }).not.toThrow();
    });

    it('should validate field-kit override syntax', () => {
      if (!isDockerAvailable()) {
        console.log('Docker Compose not available, skipping syntax validation');
        return;
      }

      expect(() => {
        execSync(
          'docker-compose -f docker-compose.yml -f docker-compose.field-kit.yml config',
          {
            cwd: projectRoot,
            stdio: 'pipe',
          }
        );
      }).not.toThrow();
    });
  });

  describe('Dockerfile Validation', () => {
    it('should have multi-stage build with correct stages', async () => {
      const dockerfilePath = path.join(projectRoot, 'Dockerfile');
      const content = await fs.readFile(dockerfilePath, 'utf-8');

      expect(content).toContain('FROM node:26.15.1-alpine AS development');
      expect(content).toContain('FROM node:26.15.1-alpine AS builder');
      expect(content).toContain('FROM node:26.15.1-alpine AS production');
    });

    it('should use non-root user in production stage', async () => {
      const dockerfilePath = path.join(projectRoot, 'Dockerfile');
      const content = await fs.readFile(dockerfilePath, 'utf-8');

      expect(content).toContain('adduser -S terrastories');
      expect(content).toContain('USER terrastories');
    });

    it('should have health check configured', async () => {
      const dockerfilePath = path.join(projectRoot, 'Dockerfile');
      const content = await fs.readFile(dockerfilePath, 'utf-8');

      expect(content).toContain('HEALTHCHECK');
    });
  });

  describe('Service Configuration', () => {
    it('should have all required services in base config', async () => {
      const composePath = path.join(projectRoot, 'docker-compose.yml');
      const content = await fs.readFile(composePath, 'utf-8');

      expect(content).toContain('api:');
      expect(content).toContain('db:');
      expect(content).toContain('tileserver:');
    });

    it('should have nginx service in production config', async () => {
      const prodComposePath = path.join(projectRoot, 'docker-compose.prod.yml');
      const content = await fs.readFile(prodComposePath, 'utf-8');

      expect(content).toContain('nginx:');
    });

    it('should have PostgreSQL database configuration', async () => {
      const composePath = path.join(projectRoot, 'docker-compose.yml');
      const content = await fs.readFile(composePath, 'utf-8');

      // V2 requires PostgreSQL as a first-class backend, but SPEC-V2 explicitly
      // excludes PostGIS/database-specific spatial extensions as dependencies.
      expect(content).toContain('POSTGRES_DB: terrastories');
      expect(content).toContain('POSTGRES_USER: terrastories');
      expect(content).toContain('pg_isready -U terrastories -d terrastories');
    });

    it('should preserve the legacy PostGIS-capable image until persisted volumes have a tested cutover', async () => {
      const composePath = path.join(projectRoot, 'docker-compose.yml');
      const composeContent = await fs.readFile(composePath, 'utf-8');
      const initDbPath = path.join(projectRoot, 'scripts/init-db.sql');
      const initDbContent = await fs.readFile(initDbPath, 'utf-8');

      // Existing named volumes may still contain PostGIS catalog objects from
      // previous releases. Keep the compatible image until a dedicated,
      // tested backup/restore or forward-migration cutover is available.
      expect(composeContent).toContain('image: postgis/postgis:13-master');

      // New databases must not create or depend on spatial extensions. The
      // compatibility image is only for old-volume safety, not V2 semantics.
      expect(initDbContent).not.toMatch(/CREATE EXTENSION[^;]*postgis/i);
      expect(initDbContent).not.toMatch(/PostGIS_version\s*\(/i);
    });
  });

  describe('Security Configuration', () => {
    it('should not expose database port in production', async () => {
      const prodComposePath = path.join(projectRoot, 'docker-compose.prod.yml');
      const content = await fs.readFile(prodComposePath, 'utf-8');

      // Compose merges lists: "ports: []" keeps the port of the base file. Only
      // "!reset" removes it, for the API, the database and the tile server.
      expect(content).not.toMatch(/ports: \[\]/);
      expect(content.match(/ports: !reset \[\]/g)).toHaveLength(3);
    });

    it('should restart production services by the restart key alone', async () => {
      const prodComposePath = path.join(projectRoot, 'docker-compose.prod.yml');
      const content = await fs.readFile(prodComposePath, 'utf-8');

      // A deploy.restart_policy takes precedence, and Docker refuses to create
      // a container with "unless-stopped" and a maximum number of attempts.
      expect(content).not.toContain('restart_policy');
      expect(content).toContain('restart: unless-stopped');
    });

    it('should have security headers in nginx config', async () => {
      const nginxPath = path.join(projectRoot, 'config/nginx/nginx.conf');
      const content = await fs.readFile(nginxPath, 'utf-8');

      expect(content).toContain('X-Frame-Options');
      expect(content).toContain('X-Content-Type-Options');
      // X-XSS-Protection is deprecated and intentionally not sent (#138).
      expect(content).not.toContain('X-XSS-Protection');
      expect(content).toContain('Content-Security-Policy');
    });

    it('should have rate limiting configured', async () => {
      const nginxPath = path.join(projectRoot, 'config/nginx/nginx.conf');
      const content = await fs.readFile(nginxPath, 'utf-8');

      expect(content).toContain('limit_req_zone');
      expect(content).toContain('limit_req');
    });

    it('should apply the uploads rate-limit zone to media locations', async () => {
      const nginxPath = path.join(projectRoot, 'config/nginx/nginx.conf');
      const content = await fs.readFile(nginxPath, 'utf-8');

      // The uploads zone exists and is stricter than the general API zone.
      expect(content).toMatch(
        /limit_req_zone\s+\$binary_remote_addr\s+zone=uploads:/
      );

      // /v2/media is a prefix location, so it also serves /v2/media/uploads*.
      const mediaBlocks = Array.from(
        content.matchAll(/location\s+(\/v2\/media[^{]*)\{([^}]*)\}/g),
        (match) => ({ location: match[1].trim(), body: match[2] })
      );

      expect(mediaBlocks.length).toBeGreaterThan(0);
      for (const { location, body } of mediaBlocks) {
        expect(body, `${location} must use the uploads zone`).toContain(
          'limit_req zone=uploads'
        );
        expect(body, `${location} must not use the api zone`).not.toContain(
          'limit_req zone=api'
        );
      }
    });
  });

  describe('Resource Constraints', () => {
    it('should have CPU and memory limits in production', async () => {
      const prodComposePath = path.join(projectRoot, 'docker-compose.prod.yml');
      const content = await fs.readFile(prodComposePath, 'utf-8');

      expect(content).toContain('cpus:');
      expect(content).toContain('memory:');
      expect(content).toContain('limits:');
    });

    it('should have reduced resources in field-kit config', async () => {
      const fieldKitComposePath = path.join(
        projectRoot,
        'docker-compose.field-kit.yml'
      );
      const content = await fs.readFile(fieldKitComposePath, 'utf-8');

      expect(content).toContain('256M'); // Lower memory limits
      expect(content).toContain('0.5'); // Lower CPU limits
    });
  });
});
