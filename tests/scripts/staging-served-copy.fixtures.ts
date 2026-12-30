/**
 * What a refresh leaves on the machine, and what wrangler answers about the
 * Worker, for the tests of the check "the Worker serves the copy of this day".
 * The shapes follow what scripts/staging/guards.ts reads.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  parseJsonc,
  refreshConfig,
  stagingNames,
} from '../../scripts/staging/guards.js';

const ROOT = resolve(__dirname, '../..');
export const ADDRESS = 'https://terrastories-staging-api.example.workers.dev';
export const VERSION = '99999999-1111-4111-8111-111111111111';
export const uuid = (digit: string) =>
  `${digit.repeat(8)}-1111-4111-8111-111111111111`;
const OLD_ID = uuid('a');
/** The database of each day in these tests. */
export const d1Id = (day: string) => uuid(day.slice(-1));

export const deployEntry = (targets: unknown = [ADDRESS]) =>
  JSON.stringify({
    type: 'deploy',
    version: 1,
    version_id: VERSION,
    targets,
  }) + '\n';

export const statusAnswer = (
  versions: unknown = [{ version_id: VERSION, percentage: 100 }]
) => JSON.stringify({ id: uuid('c'), strategy: 'percentage', versions });

export const viewAnswer = (day: string, bindings?: unknown) =>
  JSON.stringify({
    id: VERSION,
    resources: {
      bindings: bindings ?? [
        { type: 'd1', name: 'DB', id: d1Id(day) },
        {
          type: 'r2_bucket',
          name: 'MEDIA',
          bucket_name: stagingNames(day).media,
        },
      ],
    },
  });

/** The form that Wrangler 4.151.1 gives: the database id under both names. */
export const liveViewAnswer = (day: string) =>
  viewAnswer(day, [
    { type: 'd1', name: 'DB', id: d1Id(day), database_id: d1Id(day) },
    {
      type: 'r2_bucket',
      name: 'MEDIA',
      bucket_name: stagingNames(day).media,
    },
  ]);

/** Writes the config of `day` and the record of its deploy into `dir`. */
export function writeCopy(dir: string, day: string): void {
  const base = readFileSync(join(ROOT, 'wrangler.jsonc'), 'utf8')
    .replace('REPLACE-WITH-STAGING-D1-ID', OLD_ID)
    .replace('REPLACE-WITH-SUBDOMAIN', 'example');
  const list = JSON.stringify([
    { name: stagingNames(day).d1, uuid: d1Id(day) },
  ]);
  writeFileSync(
    join(dir, `wrangler.refresh-${day}.jsonc`),
    JSON.stringify(refreshConfig(parseJsonc(base), day, list))
  );
  writeFileSync(
    join(dir, `wrangler.refresh-${day}.deploy.ndjson`),
    deployEntry()
  );
}
