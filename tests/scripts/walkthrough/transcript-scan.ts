import { expect } from 'vitest';
import { scanAndBlank } from '../../../scripts/walkthrough/transcript-scan.mjs';

/**
 * No credential may be left in a transcript folder that CI uploads. A file that
 * holds one is blanked before the failure, so it is not published.
 */
export function expectNoSecrets(dir: string, secrets: string[]): void {
  expect(scanAndBlank(dir, secrets), 'files holding a secret').toEqual([]);
}
