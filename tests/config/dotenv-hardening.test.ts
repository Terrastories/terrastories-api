import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/shared/config/index.js';
import {
  bundleWorkerModule,
  startWorkerRuntime,
} from '../helpers/worker-runtime.js';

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

function describeSpawnResult(result: SpawnSyncReturns<string>): string {
  return [
    `status=${result.status} signal=${result.signal ?? ''} ` +
      `error=${result.error?.message ?? ''}`,
    result.stdout ?? '',
    result.stderr ?? '',
  ].join('\n');
}

function runNodeScriptRaw(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 120000,
  });
}

function runNodeScript(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): string {
  const result = runNodeScriptRaw(args, cwd, env);
  expect(result.status, describeSpawnResult(result)).toBe(0);
  return result.stdout;
}

/** Stubs `require('dotenv')` to throw `error`; returns a restore function. */
function stubDotenvRequireError(error: Error): () => void {
  const originalGetBuiltinModule = process.getBuiltinModule;
  const realRequire = createRequire(import.meta.url);
  process.getBuiltinModule = ((id: string) => {
    if (id === 'module') {
      return {
        createRequire: () => (request: string) => {
          if (request === 'dotenv') throw error;
          return realRequire(request);
        },
      };
    }
    return Reflect.apply(originalGetBuiltinModule, process, [id]);
  }) as typeof process.getBuiltinModule;
  return () => {
    process.getBuiltinModule = originalGetBuiltinModule;
  };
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
        delete (process.versions as { node?: string }).node;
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

  for (const missingCode of ['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND']) {
    it(`does not throw (or warn) when the dotenv module is missing (${missingCode})`, () => {
      inTempWorkDir((dir) => {
        fs.writeFileSync(path.join(dir, '.env'), 'PORT=3100\nHOST=127.0.0.1\n');
        fs.writeFileSync(
          path.join(dir, '.env.development'),
          'PORT=3200\nLOG_LEVEL=warn\n'
        );

        const error = new Error("Cannot find module 'dotenv'") as Error & {
          code?: string;
        };
        error.code = missingCode;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const restore = stubDotenvRequireError(error);
        let config: ReturnType<typeof loadConfig>;
        try {
          config = loadConfig(true, false);
          // Missing dotenv is the documented silent no-op.
          expect(warn).not.toHaveBeenCalled();
        } finally {
          restore();
          warn.mockRestore();
        }

        expect(config.server.port).toBe(3000);
        expect(config.server.host).toBe('0.0.0.0');
        expect(config.logging.level).toBe('debug');
      });
    });
  }

  it('warns once (and still no-ops) when a present dotenv fails to load', async () => {
    const previousCwd = process.cwd();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsapi-dotenv-'));
    process.chdir(dir);
    try {
      fs.writeFileSync(path.join(dir, '.env'), 'PORT=3100\nHOST=127.0.0.1\n');

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      // Raw load errors can carry local paths; the warning must stay
      // content-free and never echo the message back to the log.
      const sentinel = '/home/operator/secret-path/dotenv exploded';
      const restore = stubDotenvRequireError(new Error(sentinel));
      try {
        // Fresh module instance so the process-global warn-once flag
        // starts unset regardless of test order in this file.
        vi.resetModules();
        const fresh = await import('../../src/shared/config/index.js');
        // A broken install must be visible in development, not hidden by
        // the missing-module no-op, but must not crash configuration.
        expect(fresh.loadConfig(true, false).server.port).toBe(3000);
        expect(fresh.loadConfig(true, false).server.port).toBe(3000);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('env file loader could not be loaded')
        );
        expect(warn).not.toHaveBeenCalledWith(
          expect.stringContaining(sentinel)
        );
        expect(warn).not.toHaveBeenCalledWith(
          expect.stringContaining('/home/operator')
        );
      } finally {
        restore();
        warn.mockRestore();
      }
    } finally {
      process.chdir(previousCwd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns without loading when getBuiltinModule throws', () => {
    inTempWorkDir((dir) => {
      fs.writeFileSync(path.join(dir, '.env'), 'PORT=3100\nHOST=127.0.0.1\n');

      const originalGetBuiltinModule = process.getBuiltinModule;
      let config: ReturnType<typeof loadConfig>;
      try {
        // Covers the try/catch in getNodeRequire: workerd's createRequire
        // throws there, which must stay a no-op (see the workerd test).
        process.getBuiltinModule = (() => {
          throw new Error('module builtin unavailable');
        }) as typeof process.getBuiltinModule;
        config = loadConfig(true, false);
      } finally {
        process.getBuiltinModule = originalGetBuiltinModule;
      }

      expect(config.server.port).toBe(3000);
      expect(config.server.host).toBe('0.0.0.0');
    });
  });

  it('keeps an explicitly empty shell value instead of filling from a file', () => {
    inTempWorkDir((dir) => {
      fs.writeFileSync(path.join(dir, '.env'), 'S27_EMPTY_APP=from-file\n');
      process.env.S27_EMPTY_APP = '';
      loadConfig(true, false);
      // Only `undefined` is filled, matching dotenv.config(): '' stays ''.
      expect(process.env.S27_EMPTY_APP).toBe('');
    });
  });

  it('throws on a non-ENOENT env file read error', () => {
    inTempWorkDir((dir) => {
      fs.mkdirSync(path.join(dir, '.env.development'));
      expect(() => loadConfig(true, false)).toThrowError(/EISDIR/);
    });
  });
});

describe('loadConfig in workerd under nodejs_compat', () => {
  it('no-ops dotenv loading and serves defaults', async () => {
    const mf = startWorkerRuntime(
      await bundleWorkerModule(
        [
          "import { loadConfig } from './src/shared/config/index.js';",
          'export default { fetch() {',
          "  Object.assign(process.env, { NODE_ENV: 'development', JWT_SECRET: 'test-jwt-secret-at-least-32-characters-long', SESSION_SECRET: 'test-session-secret-at-least-32-characters-long' });",
          "  delete process.env['PORT'];",
          '  try {',
          '    const c = loadConfig(true, false);',
          "    return Response.json({ ok: true, port: c.server.port, host: c.server.host, level: c.logging.level, versionsNode: typeof process.versions?.node === 'string' ? process.versions.node : null });",
          '  } catch (e) {',
          '    return Response.json({ ok: false, error: e instanceof Error ? e.message : String(e) });',
          '  }',
          '} };',
          '',
        ].join('\n')
      ),
      {},
      { compatibilityFlags: ['nodejs_compat'] }
    );
    try {
      const res = await mf.dispatchFetch('https://worker.test/');
      const body = (await res.json()) as {
        ok?: boolean;
        port?: number;
        host?: string;
        level?: string;
        versionsNode?: string | null;
        error?: string;
      };
      // nodejs_compat (v1) makes workerd report a Node version, so the
      // versions guard alone cannot no-op there: createRequire throws in
      // workerd and getNodeRequire's catch is the layer that keeps
      // loadConfig working with defaults instead of .env files.
      expect(body).toMatchObject({
        ok: true,
        port: 3000,
        host: '0.0.0.0',
        level: 'debug',
      });
      expect(typeof body.versionsNode).toBe('string');
    } finally {
      await mf.dispose();
    }
  }, 30000);
});

describe('drizzle.config.ts env loading', () => {
  // No userinfo in the fixture URL: the probe only needs the scheme, and
  // a literal URI carrying a password is what TruffleHog flags.
  const dotenvDatabaseUrl = 'postgresql://db/from-dotenv';

  function runDrizzleProbe(
    extraEnv: Record<string, string>,
    envAsDirectory = false
  ): SpawnSyncReturns<string> {
    return withTempDir('tsapi-drizzle-env-', (dir) => {
      if (envAsDirectory) {
        fs.mkdirSync(path.join(dir, '.env'));
      } else {
        fs.writeFileSync(
          path.join(dir, '.env'),
          `DATABASE_URL=${dotenvDatabaseUrl}\n`
        );
      }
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
      return runNodeScriptRaw([tsxCli, probePath], dir, childEnv(extraEnv));
    });
  }

  function probeDatabaseUrl(extraEnv: Record<string, string>): {
    dialect: string;
    url: string;
  } {
    const result = runDrizzleProbe(extraEnv);
    expect(result.status, describeSpawnResult(result)).toBe(0);
    const lines = result.stdout.trim().split('\n').filter(Boolean);
    return JSON.parse(lines[lines.length - 1]);
  }

  it('ignores DOTENV_PATH / DOTENV_CONFIG_PATH in the shell', () => {
    const result = probeDatabaseUrl({
      DOTENV_PATH: 'evil.env',
      DOTENV_CONFIG_PATH: 'evil.env',
    });
    expect(result).toEqual({
      dialect: 'postgresql',
      url: dotenvDatabaseUrl,
    });
    // Spawns tsx (120s spawn timeout in runNodeScriptRaw); the outer
    // per-test timeout must exceed it or vitest's 60s default fires first.
  }, 180000);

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
  }, 180000);

  it('keeps an explicitly empty shell DATABASE_URL instead of filling it', () => {
    // Empty-but-present shell values are kept (only `undefined` is
    // filled), so drizzle falls back to its sqlite default exactly as
    // with dotenv.config(); a filled value would report postgresql.
    const result = probeDatabaseUrl({ DATABASE_URL: '' });
    expect(result).toEqual({ dialect: 'sqlite', url: './data.db' });
  }, 180000);

  it('throws on a non-ENOENT read error instead of silently continuing', () => {
    const result = runDrizzleProbe({}, true);
    expect(result.status, describeSpawnResult(result)).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain('EISDIR');
  }, 180000);
});

describe('tests/setup.ts env loading', () => {
  it('ignores DOTENV_PATH and DOTENV_OVERRIDE in the shell', () => {
    // A nested vitest run is the only faithful way to load setup.ts: its
    // beforeAll/afterAll hooks need a real vitest runtime. The probe dir
    // lives inside the repo so `vitest` and `vitest/config` resolve; it is
    // git-ignored and eslint-ignored for hard-kill leftovers.
    //
    // The DOTENV_PATH half cannot fail on the pre-PR code (`config({path})`
    // already won over DOTENV_PATH in dotenv 18.0.10); it guards against a
    // regression to a bare `config()`. The DOTENV_OVERRIDE half has teeth
    // against the pre-PR code. The empty-value key proves '' is kept.
    const probeDir = fs.mkdtempSync(
      path.join(repoRoot, '.dotenv-setup-probe-')
    );
    try {
      fs.writeFileSync(
        path.join(probeDir, '.env.test'),
        'S27_SETUP_PROBE=from-dotenv-test\n' +
          'S27_OVERRIDE_PROBE=from-file\n' +
          'S27_EMPTY_PROBE=from-file\n'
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
          "  fs.writeFileSync(new URL('./env-out.json', import.meta.url), JSON.stringify({ setup: process.env.S27_SETUP_PROBE, overrideProbe: process.env.S27_OVERRIDE_PROBE, emptyProbe: process.env.S27_EMPTY_PROBE }));",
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
          S27_EMPTY_PROBE: '',
        })
      );

      const out = JSON.parse(
        fs.readFileSync(path.join(probeDir, 'env-out.json'), 'utf8')
      );
      expect(out).toEqual({
        setup: 'from-dotenv-test',
        overrideProbe: 'from-shell',
        emptyProbe: '',
      });
    } finally {
      fs.rmSync(probeDir, { recursive: true, force: true });
    }
    // Nested vitest spawn allows 120s (runNodeScriptRaw); the outer
    // per-test timeout must exceed it.
  }, 180000);
});
