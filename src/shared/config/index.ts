/**
 * Configuration Management System
 *
 * Provides centralized, validated configuration for the Terrastories API.
 * Supports multiple environments: development, production, field-kit, offline, and test.
 *
 * Features:
 * - Environment-specific configuration files (.env.{environment})
 * - Zod schema validation with detailed error messages
 * - TypeScript type safety
 * - Singleton pattern for performance
 * - Health check integration
 *
 * @example
 * ```typescript
 * import { getConfig } from './shared/config';
 *
 * const config = getConfig();
 * console.log(`Server running on ${config.server.host}:${config.server.port}`);
 * console.log(`Environment: ${config.environment}`);
 * ```
 */

import { ZodError, ZodIssue } from 'zod';
import { EnvironmentSchemas, EnvironmentSchema } from './schema.js';
import type { AppConfig, Environment } from './types.js';

/** Resolve runtime mode once for both configuration and development-tool policy. */
function parseEnvironment() {
  return EnvironmentSchema.safeParse(process.env.NODE_ENV ?? 'production');
}

export function isDevelopmentEnvironment(): boolean {
  const result = parseEnvironment();
  return result.success && ['development', 'test'].includes(result.data);
}

let configInstance: AppConfig | null = null;

function detectEnvironment(): Environment {
  const result = parseEnvironment();
  if (!result.success)
    throw new Error('NODE_ENV must name a supported runtime environment');
  return result.data;
}

/**
 * Returns a Node `require` function, or null outside Node.
 *
 * dotenv is loaded this way (at call time, with no import statement) so a
 * static import cannot pull the Node-only dotenv package (fs/path/os) into
 * the Cloudflare Workers bundle built from src/worker.ts.
 */
function getNodeRequire(): NodeJS.Require | null {
  if (
    typeof process === 'undefined' ||
    typeof process.getBuiltinModule !== 'function'
  ) {
    return null;
  }
  const moduleBuiltin = process.getBuiltinModule('module');
  if (!moduleBuiltin || typeof moduleBuiltin.createRequire !== 'function') {
    return null;
  }
  return moduleBuiltin.createRequire(import.meta.url);
}

/**
 * Loads environment variables from .env files
 *
 * Follows a three-tier precedence strategy:
 * 1. Explicit process environment (CI/runtime) wins
 * 2. Environment-specific .env.{environment} fills missing values
 * 3. Base .env fills any remaining missing values
 *
 * This loader is a no-op outside Node (e.g. Cloudflare Workers): there is
 * no dotenv to load and process.env is left untouched.
 *
 * dotenv reads its own options from the process environment, so a value
 * exported by the operator — or injected into process.env by the first
 * file loaded — could change how (or whether) later files load:
 *
 * - dotenv 18.0.10 (`optionsFromEnv` in dist/index.cjs), with
 *   `DOTENV_<NAME>` winning over `DOTENV_CONFIG_<NAME>`: PATH, ENCODING,
 *   QUIET, DEBUG, OVERRIDE and FAST.
 * - dotenv 17.2.2 (`lib/env-options.js`, only used by the `dotenv/config`
 *   preload entry this loader never imports): the `DOTENV_CONFIG_*`
 *   spellings of ENCODING, PATH, QUIET, DEBUG and OVERRIDE, plus
 *   `DOTENV_CONFIG_DOTENV_KEY` (exposed as `options.DOTENV_KEY`). Its
 *   `lib/main.js` `configDotenv` reads no path/encoding/override option
 *   from the environment — only `DOTENV_CONFIG_DEBUG` /
 *   `DOTENV_CONFIG_QUIET` on the target env object, to decide logging —
 *   while `config` (never called here) reads `options.DOTENV_KEY` /
 *   `process.env.DOTENV_KEY` to enter the encrypted `.env.vault` branch.
 *
 * Neutralised on both calls below: every option is pinned explicitly
 * (`path`, `encoding: 'utf8'`, `override: false`, `quiet: true`,
 * `debug: false`, `fast: false` — 18-only, ignored by 17 — and
 * `processEnv: process.env`, which no `DOTENV_*` variable can set in
 * either version but which pins the target object), explicit options
 * win over env-derived ones in 18, and every `DOTENV_*` key is removed
 * from `process.env` around the calls (see below), so even the options
 * dotenv 17 reads from the target env ahead of the explicit ones
 * (`DOTENV_CONFIG_DEBUG` / `DOTENV_CONFIG_QUIET`, for logging) cannot
 * be driven by the runtime environment or by a file loaded earlier.
 * `DOTENV_KEY` needs no option pin: only `configDotenv()` is called,
 * which exists with the same `(options?)` signature in both versions,
 * ignores `DOTENV_KEY` in 17 (so the vault branch is unreachable), and
 * in 18 `config` is merely an alias for it.
 *
 * @param {Environment} environment - The target environment
 * @param {boolean} skipEnvFiles - Skip .env loading (useful for testing)
 */
function loadEnvironmentFile(
  environment: Environment,
  skipEnvFiles = false
): void {
  if (skipEnvFiles) {
    return; // Skip loading .env files (useful for testing)
  }

  // Outside Node (workerd) there is no dotenv and process.env is untouched.
  const nodeRequire = getNodeRequire();
  if (!nodeRequire) {
    return;
  }
  const dotenv = nodeRequire('dotenv') as typeof import('dotenv');

  // Explicit process.env values must win over dotenv files so CI/runtime
  // configuration cannot be silently replaced by local development defaults.
  // Every env-driven dotenv option is pinned on both calls (see above) so
  // neither the runtime environment nor the first file can flip encoding,
  // override, path or parser behaviour for the second file. The options
  // are built in a variable (not a fresh literal) because `fast` exists
  // only in dotenv 18's types; 17 ignores the unknown key at runtime.
  // The processEnv cast bridges the populate-input value type, which is
  // `string` in 17's types and `string | undefined` in 18's; the runtime
  // object passed is process.env either way.
  const runtimeEnvironment = process.env.NODE_ENV;
  const envFile = `.env.${environment}`;
  const pinnedOptions = {
    encoding: 'utf8',
    override: false,
    quiet: true,
    debug: false,
    fast: false,
    processEnv: process.env as Record<string, string>,
  };

  // Remove every DOTENV_* key dotenv reads in either version (the list
  // above) from process.env around both calls, so neither the runtime
  // environment nor the first file can drive dotenv's own options.
  // Non-DOTENV_* values loaded from the files stay loaded; DOTENV_*
  // keys set by a file are dropped again between the calls and after
  // the second, then the runtime's own DOTENV_* values are restored.
  const savedDotenvEnv: Record<string, string> = {};
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith('DOTENV_')) continue;
    const value = process.env[key];
    if (value !== undefined) savedDotenvEnv[key] = value;
    delete process.env[key];
  }
  const clearInjectedDotenvEnv = (): void => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('DOTENV_')) delete process.env[key];
    }
  };
  try {
    dotenv.configDotenv({ ...pinnedOptions, path: envFile });

    clearInjectedDotenvEnv();

    // Base .env only fills values that remain unset after the environment-specific
    // file, preserving precedence: process.env > .env.{environment} > .env.
    dotenv.configDotenv({ ...pinnedOptions, path: '.env' });
  } finally {
    clearInjectedDotenvEnv();
    Object.assign(process.env, savedDotenvEnv);
  }

  // Runtime mode is an operator opt-in. Files may fill configuration defaults,
  // but must not turn an unset NODE_ENV into development-tool authorization.
  if (runtimeEnvironment === undefined) delete process.env.NODE_ENV;
}

/**
 * Creates raw configuration object from environment variables
 *
 * Maps process.env values to config structure for Zod validation.
 * Undefined values will be replaced by schema defaults during validation.
 *
 * @param {Environment} environment - The target environment
 * @returns {Record<string, unknown>} Raw config object for validation
 */
function createConfigFromEnv(
  environment: Environment
): Record<string, unknown> {
  return {
    environment,
    server: {
      port: process.env.PORT,
      host: process.env.HOST,
    },
    database: {
      url: process.env.DATABASE_URL || './data.db',
      sslMode: process.env.DATABASE_SSL?.trim().toLowerCase(),
    },
    auth: {
      jwtSecret: process.env.JWT_SECRET,
      session: {
        secret: process.env.SESSION_SECRET,
        maxAge: process.env.SESSION_MAX_AGE,
        secure: process.env.SESSION_SECURE,
        httpOnly: process.env.SESSION_HTTP_ONLY,
        sameSite: process.env.SESSION_SAME_SITE,
      },
      rateLimit: {
        max: process.env.RATE_LIMIT_MAX,
        timeWindow: process.env.RATE_LIMIT_TIME_WINDOW,
      },
    },
    security: {
      password: {
        algorithm: process.env.PASSWORD_ALGORITHM,
        argon2: {
          memory: process.env.PASSWORD_ARGON2_MEMORY,
          iterations: process.env.PASSWORD_ARGON2_ITERATIONS,
          parallelism: process.env.PASSWORD_ARGON2_PARALLELISM,
        },
      },
    },
    logging: {
      level: process.env.LOG_LEVEL,
    },
    features: {
      // Feature flags are set by schema defaults based on environment
      offlineMode: undefined,
      syncEnabled: undefined,
      mediaUpload: undefined,
      adminInterface: undefined,
    },
    fileUpload: {
      uploadDir: process.env.UPLOAD_DIR,
      maxFileSizes: {
        image: process.env.MAX_IMAGE_SIZE,
        audio: process.env.MAX_AUDIO_SIZE,
        video: process.env.MAX_VIDEO_SIZE,
      },
      allowedImageTypes: process.env.ALLOWED_IMAGE_TYPES?.split(','),
      allowedAudioTypes: process.env.ALLOWED_AUDIO_TYPES?.split(','),
      allowedVideoTypes: process.env.ALLOWED_VIDEO_TYPES?.split(','),
      enableMetadataExtraction: process.env.ENABLE_METADATA_EXTRACTION,
      streamingThreshold: process.env.STREAMING_THRESHOLD,
      enableAuditLogging: process.env.ENABLE_AUDIT_LOGGING,
    },
    fileService: {
      maxSizeMB: process.env.FILES_MAX_SIZE_MB,
      enableVideo: process.env.FILES_ENABLE_VIDEO,
      encryptAtRest: process.env.FILES_ENCRYPT_AT_REST,
      uploadRateLimit: process.env.FILES_UPLOAD_RATE_LIMIT,
      baseUploadPath: process.env.FILES_BASE_UPLOAD_PATH,
      enableCulturalProtocols: process.env.FILES_ENABLE_CULTURAL_PROTOCOLS,
    },
  };
}

/**
 * Validates and loads configuration for the specified environment
 *
 * Implements singleton pattern for performance - subsequent calls return cached instance
 * unless forceReload is true or environment changes.
 *
 * @param {boolean} forceReload - Force reload even if config already loaded
 * @param {boolean} skipEnvFiles - Skip .env file loading (useful for testing)
 * @returns {AppConfig} Validated configuration object
 * @throws {Error} Detailed validation errors if configuration is invalid
 *
 * @example
 * ```typescript
 * // Normal usage
 * const config = loadConfig();
 *
 * // Force reload (useful after environment changes)
 * const config = loadConfig(true);
 *
 * // Testing usage (skip .env files)
 * const config = loadConfig(true, true);
 * ```
 */
export function loadConfig(
  forceReload = false,
  skipEnvFiles = false
): AppConfig {
  const environment = detectEnvironment();
  if (forceReload || environment !== configInstance?.environment) {
    configInstance = null;
  }

  if (configInstance && !forceReload) {
    return configInstance;
  }

  try {
    // Runtime mode was validated before consulting the cache or dotenv files.
    // Step 2: Load environment files (environment-specific overrides base)
    loadEnvironmentFile(environment, skipEnvFiles);

    // Step 3: Create raw config from environment variables
    const rawConfig = createConfigFromEnv(environment);

    // Step 4: Get environment-specific schema for validation
    const schema = EnvironmentSchemas[environment];

    // Step 5: Validate and parse configuration with Zod
    configInstance = schema.parse(rawConfig);

    return configInstance;
  } catch (error) {
    if (error instanceof ZodError) {
      // Transform Zod errors into user-friendly messages
      const errorMessages =
        error.issues?.map((err: ZodIssue) => {
          return err.message;
        }) || [];

      const message =
        errorMessages.length > 0
          ? `Configuration validation failed:\n${errorMessages.join('\n')}`
          : `Configuration validation failed: ${error.message}`;
      throw new Error(message);
    }

    // Re-throw non-validation errors
    throw error;
  }
}

/**
 * Gets the current configuration instance
 *
 * Convenience function that loads configuration if not already loaded.
 * Uses singleton pattern for performance optimization.
 *
 * @returns {AppConfig} The current configuration instance
 *
 * @example
 * ```typescript
 * const config = getConfig();
 * const server = fastify({ logger: { level: config.logging.level } });
 * ```
 */
export function getConfig(): AppConfig {
  return loadConfig();
}

/**
 * Validates the current configuration without loading
 *
 * Used for health checks and startup validation.
 * Returns validation status with detailed error messages if invalid.
 *
 * @returns {object} Validation result with status and optional errors
 *
 * @example
 * ```typescript
 * const result = validateConfig();
 * if (!result.valid) {
 *   console.error('Config errors:', result.errors);
 * }
 * ```
 */
export function validateConfig(): { valid: boolean; errors?: string[] } {
  try {
    loadConfig();
    return { valid: true };
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown validation error';
    return {
      valid: false,
      errors: errorMessage.split('\n').filter((line) => line.trim()),
    };
  }
}

// Export types for convenience
export type { AppConfig, Environment } from './types.js';
