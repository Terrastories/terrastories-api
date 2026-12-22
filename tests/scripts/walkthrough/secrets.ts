import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from 'vitest';

/**
 * No credential may be left in a transcript folder that CI uploads. A file that
 * holds one is blanked before the failure, so it is not published.
 */
export async function expectNoSecrets(
  dir: string,
  secrets: string[]
): Promise<void> {
  const leaked: string[] = [];
  for (const name of await readdir(dir)) {
    const text = await readFile(join(dir, name), 'utf8');
    if (
      secrets.some((s) => text.includes(s)) ||
      /\b[a-f0-9]{64}\b|ts_session=(?!\*\*\*)[^;\s"]|\$2[aby]\$\d\d\$[./A-Za-z0-9]/.test(
        text
      )
    ) {
      await writeFile(join(dir, name), 'withheld: it held a secret\n');
      leaked.push(name);
    }
  }
  expect(leaked, 'files holding a secret').toEqual([]);
}
