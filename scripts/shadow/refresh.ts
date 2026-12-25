/**
 * Load one V1 capture into a new copy for the shadow (V2 on Node) and switch
 * the shadow to it (#429). Operator guide: REFRESH.md.
 *
 *   ROOT/copies/<capture time>/   v2.sqlite, media/ and transform/ of one copy
 *   ROOT/current                  symbolic link to the copy that V2 serves
 *
 * A copy gets its final name only after it is verified. Nothing here deletes a
 * copy. The output holds counts and capture times only.
 */
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  rename,
  stat,
  statfs,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { getMigrationPlan } from '../../src/db/migrate.js';
import { fsyncPath } from '../../src/migration/rails/fsync.js';
import {
  loadTransformOutput,
  presentObjects,
  verifyTransformOutput,
} from '../../src/migration/v2/load.js';
import { sha256OfFile } from '../../src/migration/v2/media.js';
import {
  ManualReviewRequiredError,
  V2_DATABASE_FILENAME,
  transformRailsBundle,
  type TransformRailsOptions,
} from '../../src/migration/v2/transform.js';
import { RefusedError } from './crawl.js';

const USAGE = `usage:
  shadow:refresh load --root DIR --bundle DIR --captured-at 2026-12-01T03:02:11Z
    [--community ID_OR_SLUG ...] [--include-system-users] [--allow-manual]
    [--require-media-conversion]
  shadow:refresh use --root DIR --copy 20261201T030211Z
  shadow:refresh status --root DIR`;

const COPY_NAME = /^\d{8}T\d{6}Z$/;
type Stage = 'transform' | 'load' | 'verify' | 'switch';

export interface LoadCopyOptions extends Omit<
  TransformRailsOptions,
  'outputDir'
> {
  root: string;
  /** Name of the copy: when V1 was captured. */
  copy: string;
  /** Test seam: runs before each stage. At switch the copy has its final name. */
  beforeStage?: (stage: Stage, directory: string) => Promise<void>;
}

const exists = (name: string) =>
  stat(name).then(
    () => true,
    () => false
  );

/** Whole seconds with a time zone, so that the name states the exact time. */
export function copyName(capturedAt: string): string {
  const time = new Date(capturedAt);
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(Z|[+-]\d\d:\d\d)$/.test(capturedAt) ||
    Number.isNaN(time.getTime()) ||
    time.getTime() > Date.now()
  )
    throw new RefusedError(
      '--captured-at must be a past time such as 2026-12-01T03:02:11Z'
    );
  return time.toISOString().replace(/[-:]|\.000/g, '');
}

/** The database is sound and this release can serve it. */
function checkDatabase(
  directory: string,
  counts: Record<string, number> = {}
): void {
  const file = path.join(directory, V2_DATABASE_FILENAME);
  const database = new Database(file, { readonly: true, fileMustExist: true });
  try {
    if (database.pragma('integrity_check', { simple: true }) !== 'ok')
      throw new Error('The database is damaged');
    if ((database.pragma('foreign_key_check') as unknown[]).length > 0)
      throw new Error('The database has rows that point to missing rows');
    // Exactly this release's migrations, as the loader requires: a newer
    // release adds some, and this one must not serve its schema.
    const applied = database
      .prepare('SELECT hash FROM __drizzle_migrations ORDER BY created_at')
      .pluck()
      .all();
    const expected = readMigrationFiles(getMigrationPlan(file));
    if (applied.join() !== expected.map(({ hash }) => hash).join())
      throw new Error('The database does not have the schema of this release');
    for (const [table, expected] of Object.entries(counts)) {
      const rows = database
        .prepare(`SELECT count(*) FROM "${table}"`)
        .pluck()
        .get();
      if (rows !== expected)
        throw new Error('A table does not hold the rows of the manifest');
    }
  } finally {
    database.close();
  }
}

/** The loaded copy holds the rows and files of the manifest, and no others. */
async function verifyCopy(directory: string) {
  const { manifest, objects } = await verifyTransformOutput(
    path.join(directory, 'transform')
  );
  checkDatabase(directory, manifest.canonicalCounts);
  const [loaded, converted] = await Promise.all(
    [directory, path.join(directory, 'transform')].map((from) =>
      sha256OfFile(path.join(from, V2_DATABASE_FILENAME))
    )
  );
  if (loaded?.sha256 !== converted?.sha256)
    throw new Error('The database differs from the converted capture');
  const media = path.join(directory, 'media');
  const present = await presentObjects(media, objects);
  const files = (
    await readdir(media, { recursive: true, withFileTypes: true })
  ).filter((entry) => !entry.isDirectory());
  if (present.size !== objects.length || files.length !== objects.length)
    throw new Error('The media directory does not hold the manifest files');
  return {
    rows: Object.values(manifest.canonicalCounts).reduce((a, b) => a + b, 0),
    files: files.length,
    manual: manifest.manual.length,
    warnings: manifest.warnings.length,
  };
}

/** Atomic: ROOT/current is always the old link or the new one. */
async function switchTo(root: string, copy: string): Promise<void> {
  const temporary = path.join(root, `.current-${randomUUID()}`);
  await symlink(path.join('copies', copy), temporary);
  try {
    await rename(temporary, path.join(root, 'current'));
  } catch (error) {
    await unlink(temporary);
    throw error;
  }
  await fsyncPath(root);
}

/** A failed stage. The message is safe to print; the cause may not be. */
class StageError extends Error {
  constructor(
    readonly stage: Stage,
    cause: unknown
  ) {
    const error = cause as { code?: unknown; cause?: { code?: unknown } };
    const code = error.code ?? error.cause?.code;
    super(
      `stopped at ${stage}` +
        (cause instanceof ManualReviewRequiredError
          ? `: ${cause.items.length} MANUAL rows; correct them in V1 or pass --allow-manual to leave them out`
          : typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)
            ? ` (${code})`
            : ''),
      { cause }
    );
  }
}

/**
 * transform/ and media/ each hold about as much as the capture. This is a lower
 * limit: converted files need more.
 */
export async function checkSpace(
  bundleDir: string,
  root: string,
  free?: number
): Promise<void> {
  const entries = await readdir(bundleDir, {
    recursive: true,
    withFileTypes: true,
  }).catch(() => {
    throw new RefusedError('--bundle cannot be read');
  });
  let needed = 0;
  for (const entry of entries)
    if (entry.isFile())
      needed += 2 * (await stat(path.join(entry.parentPath, entry.name))).size;
  const disk = await statfs(root);
  free ??= disk.bavail * disk.bsize;
  const mib = (bytes: number) => Math.ceil(bytes / 1024 ** 2);
  if (free < needed)
    throw new RefusedError(
      `not enough disk space: ${mib(needed)} MiB needed, ${mib(free)} MiB free`
    );
}

export async function loadCopy(options: LoadCopyOptions) {
  const { root, copy, beforeStage, ...transform } = options;
  const copies = path.join(root, 'copies');
  const target = path.join(copies, copy);
  if (await exists(target))
    throw new RefusedError(
      'a copy with this capture time exists already; run status, and use can switch to it'
    );
  await mkdir(copies, { recursive: true, mode: 0o700 });
  await checkSpace(options.bundleDir, root);
  // Always new and empty. After a failure it stays, for a person to look at.
  let directory = await mkdtemp(`${target}.unverified-`);
  let stage: Stage = 'transform';
  const begin = async (next: Stage) => {
    stage = next;
    await beforeStage?.(stage, directory);
  };
  try {
    const transformDir = path.join(directory, 'transform');
    await begin('transform');
    await transformRailsBundle({ ...transform, outputDir: transformDir });
    await begin('load');
    await loadTransformOutput({
      transformDir,
      target: 'node-sqlite',
      dataDir: directory,
      storageRoot: path.join(directory, 'media'),
    });
    await begin('verify');
    const counts = await verifyCopy(directory);
    // Fails if another load took the name meanwhile: that copy is not empty.
    await rename(directory, target);
    directory = target;
    await begin('switch');
    await fsyncPath(copies);
    await switchTo(root, copy);
    return counts;
  } catch (error) {
    // Messages of the migration steps can name rows, files or communities.
    await writeFile(
      path.join(directory, 'error.txt'),
      `${stage}: ${error instanceof Error ? error.message : 'unknown'}\n`,
      { mode: 0o600 }
    ).catch(() => undefined);
    throw new StageError(stage, error);
  }
}

/** A deletion that was interrupted, or a lost file. No hashing: it is quick. */
async function checkFiles(directory: string): Promise<void> {
  const database = new Database(path.join(directory, V2_DATABASE_FILENAME), {
    readonly: true,
    fileMustExist: true,
  });
  let files: Array<{ key: string; size: number }>;
  try {
    files = database
      .prepare(
        'SELECT coalesce(storage_key, path) AS key, coalesce(byte_size, size) AS size FROM files WHERE is_active = 1'
      )
      .all() as typeof files;
  } finally {
    database.close();
  }
  let bad = 0;
  for (const { key, size } of files) {
    const found = await stat(path.join(directory, 'media', key)).catch(
      () => undefined
    );
    if (!found?.isFile() || found.size !== size) bad += 1;
  }
  if (bad > 0)
    throw new RefusedError(
      `${bad} media files of this copy are missing or have the wrong size`
    );
}

/** Switch to a copy that was loaded and verified before. */
export async function useCopy(root: string, copy: string): Promise<void> {
  const directory = path.join(root, 'copies', copy);
  if (!COPY_NAME.test(copy) || !(await exists(directory)))
    throw new RefusedError('--copy is not a verified copy; see status');
  if (!(await exists(path.join(directory, 'media'))))
    throw new RefusedError('this copy has no media directory');
  try {
    checkDatabase(directory);
  } catch {
    throw new RefusedError(
      'the database of this copy is damaged or of another release'
    );
  }
  await checkFiles(directory);
  await switchTo(root, copy);
}

export async function listCopies(root: string) {
  const names = (await readdir(path.join(root, 'copies'))).sort();
  const link = await readlink(path.join(root, 'current')).catch(() => '');
  const current = path.basename(link);
  return names.map((name) => ({
    name,
    state: !COPY_NAME.test(name)
      ? 'not usable'
      : name === current
        ? 'current'
        : 'not in use',
  }));
}

export async function run(
  argv: string[],
  print: (line: string) => void = console.log
): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        root: { type: 'string' },
        bundle: { type: 'string' },
        'captured-at': { type: 'string' },
        copy: { type: 'string' },
        community: { type: 'string', multiple: true },
        'include-system-users': { type: 'boolean' },
        'allow-manual': { type: 'boolean' },
        'require-media-conversion': { type: 'boolean' },
      },
    });
    const [command, ...rest] = positionals;
    if (!values.root || rest.length > 0) throw new RefusedError(USAGE);
    // npm runs scripts from the repository root, not from your folder.
    const file = (name: string) =>
      path.resolve(process.env.INIT_CWD ?? process.cwd(), name);
    const root = file(values.root);
    if (command === 'load' && values.bundle && values['captured-at']) {
      const counts = await loadCopy({
        root,
        copy: copyName(values['captured-at']),
        bundleDir: file(values.bundle),
        communities: values.community,
        includeSystemUsers: values['include-system-users'],
        allowManual: values['allow-manual'],
        requireMediaConversion: values['require-media-conversion'],
      });
      print(
        `verified: ${counts.rows} rows, ${counts.files} files; ` +
          `${counts.manual} MANUAL rows left out, ${counts.warnings} warnings`
      );
    } else if (command === 'use' && values.copy) {
      await useCopy(root, values.copy);
    } else if (command !== 'status') {
      throw new RefusedError(USAGE);
    }
    for (const { name, state } of await listCopies(root))
      print(`copy ${name}: ${state}`);
    if (command !== 'status')
      print('switched. Restart V2: until then it serves the copy before.');
    return 0;
  } catch (error) {
    print(
      error instanceof RefusedError || error instanceof StageError
        ? `refresh: ${error.message}`
        : (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')
          ? USAGE
          : 'refresh: did not finish'
    );
    if (error instanceof StageError)
      print(
        error.stage === 'switch'
          ? 'The new copy is verified and has its final name. Run status to see which copy is current; use can switch to the new one. The reason is in error.txt of the new copy; it can name community data.'
          : 'The copy in use was not changed. The reason is in error.txt of the unverified copy; it can name community data.'
      );
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
)
  process.exitCode = await run(process.argv.slice(2));
