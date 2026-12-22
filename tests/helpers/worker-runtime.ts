/**
 * Shared workerd runtime for the Hono worker tests and the Workers persona
 * QA fixture (#199).
 *
 * Both need the same three steps: bundle `src/worker.ts` (behind a
 * caller-supplied gateway module) into a browser-platform ESM string with no
 * runtime imports, execute it in workerd through Miniflare with the D1 `DB`
 * and R2 `MEDIA` bindings of the Workers Free profile, and apply the
 * repository's SQLite migrations to D1 through the binding.
 */
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

/** Same compatibility date tests/hono/worker.test.ts pinned first. */
const compatibilityDate = '2026-04-26';

/** The D1 binding type Miniflare actually hands back, whatever the pin. */
export type MiniflareD1Database = Awaited<
  ReturnType<Miniflare['getD1Database']>
>;

/**
 * Bundle a worker gateway (which imports from `./src/worker.js`) to a single
 * ESM script for workerd. Fails when any output still imports anything at
 * runtime: the script must execute with no Node modules and no network.
 *
 * Also returns `inputs`: the esbuild metafile input paths bundled into the
 * script, so callers can assert on what the bundle included (for example,
 * that no `dotenv/` files are present).
 */
export async function bundleWorkerModuleInputs(
  contents: string
): Promise<{ script: string; inputs: string[] }> {
  const bundle = await build({
    stdin: {
      contents,
      resolveDir: process.cwd(),
      sourcefile: 'worker-fixture.ts',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'esm',
    metafile: true,
    external: ['path', 'os', 'crypto'],
  });
  for (const output of Object.values(bundle.metafile!.outputs))
    if (output.imports.length > 0)
      throw new Error(
        `worker bundle must import nothing at runtime: ${output.imports
          .map((dependency) => dependency.path)
          .join(', ')}`
      );
  return {
    script: bundle.outputFiles![0].text,
    inputs: Object.keys(bundle.metafile!.inputs),
  };
}

/**
 * Miniflare's synchronous calls (`db.prepare`) wait on a shared flag that its
 * worker thread sets and then notifies. When the caller sees the flag before
 * the notify, that late notify can wake the caller's NEXT call before its
 * answer exists, and Miniflare fails with `message?.id === id`. Waiting again
 * while the flag is unchanged is the missing check; it hides no other error.
 */
const atomicsWait = Atomics.wait;
Atomics.wait = ((
  flags: Int32Array,
  index: number,
  value: number,
  timeout?: number
) => {
  let result = atomicsWait(flags, index, value, timeout);
  while (
    timeout === undefined &&
    result === 'ok' &&
    Atomics.load(flags, index) === value
  )
    result = atomicsWait(flags, index, value);
  return result;
}) as typeof Atomics.wait;

/** Bundle a worker gateway; see {@link bundleWorkerModuleInputs}. */
export async function bundleWorkerModule(contents: string): Promise<string> {
  return (await bundleWorkerModuleInputs(contents)).script;
}

/**
 * Run a bundled worker in workerd with the Workers Free bindings. Plain
 * bindings default the runtime to the validator's test mode (#150) so the
 * fixtures keep exercising application behavior; production-mode refusals
 * have their own dedicated coverage in tests/hono/worker-config.test.ts.
 */
export function startWorkerRuntime(
  script: string,
  bindings: Record<string, string> = { ENVIRONMENT: 'test' },
  options: {
    compatibilityDate?: string;
    compatibilityFlags?: string[];
    unsafeTriggerHandlers?: boolean;
  } = {}
): Miniflare {
  return new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script,
      compatibilityDate: options.compatibilityDate ?? compatibilityDate,
      compatibilityFlags: options.compatibilityFlags,
      d1Databases: ['DB'],
      r2Buckets: ['MEDIA', 'ERASURE_RECORDS'],
      bindings,
      unsafeTriggerHandlers: options.unsafeTriggerHandlers,
    })
  );
}

/**
 * Apply the repository's SQLite migrations to a D1 binding: the journal's
 * statements in order, split on Drizzle's breakpoint marker, batched in
 * chunks of 50 exactly like the D1 `batch` limit allows.
 */
export async function applyD1Migrations(
  db: MiniflareD1Database,
  directory = 'src/db/migrations'
): Promise<void> {
  const journal = JSON.parse(
    await readFile(`${directory}/meta/_journal.json`, 'utf8')
  );
  const statements: string[] = [];
  for (const entry of journal.entries) {
    const source = await readFile(`${directory}/${entry.tag}.sql`, 'utf8');
    statements.push(
      ...source
        .split('--> statement-breakpoint')
        .map((sql) => sql.trim())
        .filter(Boolean)
    );
  }
  for (let offset = 0; offset < statements.length; offset += 50)
    await db.batch(
      statements.slice(offset, offset + 50).map((sql) => db.prepare(sql))
    );
}
