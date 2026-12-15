/**
 * Single-file `.env` loading shared by the Node-only loaders
 * (`drizzle.config.ts`, `tests/setup.ts`, and the dynamic-require loader in
 * `./index.ts`). This module has no runtime imports: callers pass the
 * `readFileSync` / `parse` functions they already have, so importing it
 * from the Workers-bundled config module cannot pull `node:fs` or the
 * dotenv package into the workerd bundle.
 *
 * Files are read and parsed directly instead of calling
 * `dotenv.config()`: that entry point merges `DOTENV_*` /
 * `DOTENV_CONFIG_*` shell variables into its options, so shell
 * `DOTENV_OVERRIDE` could replace explicit values (verified in the
 * installed dotenv 18.0.10). `dotenv.parse()` is pure by contrast: it
 * reads nothing from `process.env`, and 18's optional `fast` parse option
 * is taken only from an explicit argument, which callers omit.
 */
export type ReadEnvFile = (filePath: string, encoding: 'utf8') => string;
export type ParseEnvContent = (content: string) => Record<string, string>;

/**
 * Copies parsed values into `targetEnv`, filling only keys that are still
 * `undefined`: an explicitly empty shell value (`KEY=`) is kept, matching
 * `dotenv.config()`. `DOTENV_*` keys from a file never reach the target,
 * so a file cannot steer later loading through dotenv control keys.
 */
export function populateEnvFromParsed(
  parsed: Record<string, string>,
  targetEnv: NodeJS.ProcessEnv
): void {
  for (const [key, value] of Object.entries(parsed)) {
    if (key.startsWith('DOTENV_')) continue;
    if (targetEnv[key] === undefined) targetEnv[key] = value;
  }
}

/**
 * Loads one env file into `targetEnv`. A missing file (`ENOENT`) is
 * skipped; any other read error is thrown, unlike `dotenv.config()`,
 * which only returned `{ error }` that the old callers ignored. Throwing
 * surfaces a present-but-unreadable file instead of silently falling
 * back to defaults.
 */
export function loadEnvFile(
  filePath: string,
  readFileSync: ReadEnvFile,
  parse: ParseEnvContent,
  targetEnv: NodeJS.ProcessEnv
): void {
  let content: string;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as { code?: unknown })?.code === 'ENOENT') return;
    throw error;
  }
  populateEnvFromParsed(parse(content), targetEnv);
}
