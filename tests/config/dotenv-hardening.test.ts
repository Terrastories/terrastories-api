import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/shared/config/index.js';

const repoRoot = process.cwd();

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function inTempWorkDir(fn: (dir: string) => void): void {
  const previousCwd = process.cwd();
  withTempDir('tsapi-dotenv-', (dir) => {
    process.chdir(dir);
    try {
      fn(dir);
    } finally {
      process.chdir(previousCwd);
    }
  });
}

function childEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key.startsWith('DOTENV_') ||
      key.startsWith('VITEST') ||
      key.startsWith('S27_')
    ) {
      continue;
    }
    if (value !== undefined) env[key] = value;
  }
  delete env.DATABASE_URL;
  return { ...env, ...overrides };
}

function runNodeScript(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): string {
  const result = spawnSync(process.execPath, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 120000,
  });
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  return result.stdout;
}

describe('dotenv loading outside Node', () => {
  let savedEnv: NodeJS.ProcessEnv = {};

  beforeEach(() => {
    savedEnv = { ...process.env };
    process.env.NODE_ENV = 'development';
    process.env.JWT_SECRET = 'test-jwt-secret-at-least-32-characters-long';
    process.env.SESSION_SECRET =
      'test-session-secret-at-least-32-characters-long';
    delete process.env.PORT;
    delete process.env.HOST;
    delete process.env.LOG_LEVEL;
    delete process.env.DATABASE_URL;
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('DOTENV_')) delete process.env[key];
    }
  });

  afterEach(() => {
    process.env = savedEnv;
  });

  it('returns without loading env files when process.versions.node is absent', () => {
    inTempWorkDir((dir) => {
      fs.writeFileSync(path.join(dir, '.env'), 'PORT=3100\nHOST=127.0.0.1\n');
      fs.writeFileSync(
        path.join(dir, '.env.development'),
        'PORT=3200\nLOG_LEVEL=warn\n'
      );

      const originalNodeVersion = process.versions.node;
      let config: ReturnType<typeof loadConfig>;
      try {
        // Simulate a nodejs_compat-style runtime: getBuiltinModule is
        // present, but this is not Node, so no file may load.
        delete process.versions.node;
        config = loadConfig(true, false);
      } finally {
        Object.defineProperty(process.versions, 'node', {
          value: originalNodeVersion,
          writable: false,
          enumerable: true,
          configurable: true,
        });
      }

      // Development defaults, not the values in the temp-dir files.
      expect(config.server.port).toBe(3000);
      expect(config.server.host).toBe('0.0.0.0');
      expect(config.logging.level).toBe('debug');
    });
  });

  it('does not throw when the dotenv module cannot be required', () => {
    inTempWorkDir((dir) => {
      fs.writeFileSync(path.join(dir, '.env'), 'PORT=3100\nHOST=127.0.0.1\n');
      fs.writeFileSync(
        path.join(dir, '.env.development'),
        'PORT=3200\nLOG_LEVEL=warn\n'
      );

      const originalGetBuiltinModule = process.getBuiltinModule;
      const realRequire = createRequire(import.meta.url);
      let config: ReturnType<typeof loadConfig>;
      try {
        process.getBuiltinModule = ((id: string) => {
          if (id === 'module') {
            return {
              createRequire: () => (request: string) => {
                if (request === 'dotenv') {
                  const error = new Error(
                    "Cannot find module 'dotenv'"
                  ) as Error & { code?: string };
                  error.code = 'MODULE_NOT_FOUND';
                  throw error;
                }
                return realRequire(request);
              },
            };
          }
          return Reflect.apply(originalGetBuiltinModule, process, [id]);
        }) as typeof process.getBuiltinModule;

        config = loadConfig(true, false);
      } finally {
        process.getBuiltinModule = originalGetBuiltinModule;
      }

      // Missing dotenv is a no-op: development defaults, no file values.
      expect(config.server.port).toBe(3000);
      expect(config.server.host).toBe('0.0.0.0');
      expect(config.logging.level).toBe('debug');
    });
  });
});

describe('drizzle.config.ts env loading', () => {
  function probeDatabaseUrl(extraEnv: Record<string, string>): {
    dialect: string;
    url: string;
  } {
    return withTempDir('tsapi-drizzle-env-', (dir) => {
      fs.writeFileSync(
        path.join(dir, '.env'),
        'DATABASE_URL=postgresql://db/from-dotenv\n'
      );
      fs.writeFileSync(
        path.join(dir, 'evil.env'),
        'DATABASE_URL=./from-evil.db\n'
      );
      const probePath = path.join(dir, 'probe.ts');
      fs.writeFileSync(
        probePath,
        [
          `import config from ${JSON.stringify(
            path.join(repoRoot, 'drizzle.config.ts')
          )};`,
          'console.log(JSON.stringify({ dialect: config.dialect, url: config.dbCredentials.url }));',
          '',
        ].join('\n')
      );
      const tsxCli = path.join(
        repoRoot,
        'node_modules',
        'tsx',
        'dist',
        'cli.mjs'
      );
      const stdout = runNodeScript(
        [tsxCli, probePath],
        dir,
        childEnv(extraEnv)
      );
      const lines = stdout.trim().split('\n').filter(Boolean);
      return JSON.parse(lines[lines.length - 1]);
    });
  }

  it('ignores DOTENV_PATH / DOTENV_CONFIG_PATH in the shell', () => {
    const result = probeDatabaseUrl({
      DOTENV_PATH: 'evil.env',
      DOTENV_CONFIG_PATH: 'evil.env',
    });
    expect(result).toEqual({
      dialect: 'postgresql',
      url: 'postgresql://db/from-dotenv',
    });
  });

  it('ignores DOTENV_OVERRIDE / DOTENV_CONFIG_OVERRIDE in the shell', () => {
    const result = probeDatabaseUrl({
      DATABASE_URL: 'postgresql://shell/shelldb',
      DOTENV_OVERRIDE: 'true',
      DOTENV_CONFIG_OVERRIDE: 'true',
    });
    expect(result).toEqual({
      dialect: 'postgresql',
      url: 'postgresql://shell/shelldb',
    });
  });
});

describe('tests/setup.ts env loading', () => {
  it('ignores DOTENV_PATH and DOTENV_OVERRIDE in the shell', () => {
    // A nested vitest run is the only faithful way to load setup.ts: its
    // beforeAll/afterAll hooks need a real vitest runtime. The probe dir
    // lives inside the repo so `vitest` and `vitest/config` resolve.
    const probeDir = fs.mkdtempSync(
      path.join(repoRoot, '.dotenv-setup-probe-')
    );
    try {
      fs.writeFileSync(
        path.join(probeDir, '.env.test'),
        'S27_SETUP_PROBE=from-dotenv-test\nS27_OVERRIDE_PROBE=from-file\n'
      );
      fs.writeFileSync(
        path.join(probeDir, 'evil.env'),
        'S27_SETUP_PROBE=from-evil\nS27_OVERRIDE_PROBE=from-evil\n'
      );
      fs.writeFileSync(
        path.join(probeDir, 'vitest.config.ts'),
        [
          "import { defineConfig } from 'vitest/config';",
          'export default defineConfig({',
          '  root: process.cwd(),',
          '  test: {',
          "    environment: 'node',",
          "    pool: 'forks',",
          `    setupFiles: [${JSON.stringify(
            path.join(repoRoot, 'tests/setup.ts')
          )}],`,
          "    include: ['probe.test.ts'],",
          '  },',
          '});',
          '',
        ].join('\n')
      );
      fs.writeFileSync(
        path.join(probeDir, 'probe.test.ts'),
        [
          "import { it, expect } from 'vitest';",
          "import fs from 'node:fs';",
          "it('records env', () => {",
          "  fs.writeFileSync(new URL('./env-out.json', import.meta.url), JSON.stringify({ setup: process.env.S27_SETUP_PROBE, overrideProbe: process.env.S27_OVERRIDE_PROBE }));",
          '  expect(true).toBe(true);',
          '});',
          '',
        ].join('\n')
      );

      const vitestCli = path.join(
        repoRoot,
        'node_modules',
        'vitest',
        'vitest.mjs'
      );
      runNodeScript(
        [vitestCli, 'run'],
        probeDir,
        childEnv({
          DOTENV_PATH: 'evil.env',
          DOTENV_CONFIG_PATH: 'evil.env',
          DOTENV_OVERRIDE: 'true',
          DOTENV_CONFIG_OVERRIDE: 'true',
          S27_OVERRIDE_PROBE: 'from-shell',
        })
      );

      const out = JSON.parse(
        fs.readFileSync(path.join(probeDir, 'env-out.json'), 'utf8')
      );
      expect(out).toEqual({
        setup: 'from-dotenv-test',
        overrideProbe: 'from-shell',
      });
    } finally {
      fs.rmSync(probeDir, { recursive: true, force: true });
    }
  });
});
