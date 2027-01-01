import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  parseAcceptRepairs,
  repairSummaryLines,
  transformRailsBundle,
  type TransformRailsOptions,
} from '../src/migration/v2/transform.js';

export type ParsedTransformArgs =
  { help: true } | ({ help: false } & TransformRailsOptions);

export function usage(): string {
  return `Rails migration transform (stage 2 of Rails -> V2 migration)

Usage:
  npm run migrate:rails:transform -- \
    --bundle <verified-stage-1-bundle> \
    --output <new-output-directory> \
    [--community <id|slug> ...] \
    [--include-system-users] \
    [--assign-users <file>] \
    [--allow-manual] \
    [--accept-repairs <community id>=<count> ...] \
    [--require-media-conversion]

Verifies the Stage-1 bundle (archive, row digests, blob checksums) and fails
closed, then writes to a new owner-only directory (never overwritten):
  v2.sqlite              canonical V2 SQLite database (migrations applied)
  legacy-archive.sqlite  rows/fields not represented canonically (restricted)
  v2-media/              verified media files (tenant-scoped storage keys)
  archive-media/         protected archive objects (orphans, variants, previews)
  manifest.json          counts, dispositions, id remaps, warnings, checksums,
                         and one disposition per source blob
  migration-report.json  every row a rule repaired or left out: table, id,
                         code, action, field; no value and no name
  manual-review.json     MANUAL ids and codes (with --allow-manual only)
  validation-summary.txt counts only; no contents or secrets

Options:
  --community <id|slug>   Repeatable. Import only selected communities; all
                          other rows get disposition not_selected.
  --include-system-users  Also import null-community super_admin users.
  --assign-users <file>   Private list that puts users without a community in
                          one. First line "user_id,community_id", then one
                          "<user id>,<community id>" line per user. Any wrong
                          entry fails the run. Never commit this file.
  --allow-manual          Exclude MANUAL items and list them instead of failing.
                          For rehearsals only: the cutover runbook forbids it
                          on the day.
  --accept-repairs <community id>=<count>
                          Repeatable. A community with more than 20 repaired or
                          left-out rows, or more than 2 % of a table (from 5
                          rows), stops the run. This passes the exact count
                          the owner approved for that community; any other
                          count stops. See migration-report.json; a stopped
                          run writes it to <output>.stopped-<id>/.
  --require-media-conversion
                          Fail if an SVG or MPEG attachment cannot be converted
                          (default: keep it archive-only and report it).

Media: blobs become files + attachments (one file per destination community);
SVG is converted to PNG and MPEG video to WebM (needs ffmpeg and ffprobe with
libvpx-vp9 and libopus), with the original archived; orphan/derived payloads
are archived. Load the result with migrate:rails:load.
`;
}

export function parseArgs(argv: string[]): ParsedTransformArgs {
  let bundleDir: string | undefined;
  let outputDir: string | undefined;
  let assignUsersFile: string | undefined;
  let includeSystemUsers = false;
  let allowManual = false;
  let requireMediaConversion = false;
  const communities: string[] = [];
  const acceptRepairs: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') return { help: true };
    if (argument === '--include-system-users') {
      includeSystemUsers = true;
      continue;
    }
    if (argument === '--allow-manual') {
      allowManual = true;
      continue;
    }
    if (argument === '--require-media-conversion') {
      requireMediaConversion = true;
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) {
      throw new Error('Missing value for ' + (argument ?? 'argument'));
    }
    switch (argument) {
      case '--bundle':
        bundleDir = value;
        break;
      case '--output':
        outputDir = value;
        break;
      case '--assign-users':
        if (assignUsersFile !== undefined) {
          throw new Error(
            '--assign-users can be given only once; put every user in one list'
          );
        }
        assignUsersFile = value;
        break;
      case '--community':
        communities.push(value);
        break;
      case '--accept-repairs':
        acceptRepairs.push(value);
        break;
      default:
        throw new Error('Unknown argument: ' + (argument ?? ''));
    }
    index += 1;
  }

  if (!bundleDir) throw new Error('--bundle is required');
  if (!outputDir) throw new Error('--output is required');
  return {
    help: false,
    bundleDir,
    outputDir,
    includeSystemUsers,
    allowManual,
    requireMediaConversion,
    ...(assignUsersFile !== undefined ? { assignUsersFile } : {}),
    ...(communities.length > 0 ? { communities } : {}),
    ...(acceptRepairs.length > 0
      ? { acceptRepairs: parseAcceptRepairs(acceptRepairs) }
      : {}),
  };
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(usage());
    return;
  }
  const manifest = await transformRailsBundle(parsed);
  // Counts only: never print row contents, secrets, hashes or database URLs.
  const imported = Object.values(manifest.canonicalCounts).reduce(
    (sum, count) => sum + count,
    0
  );
  process.stdout.write(
    'Rails transform complete (' +
      manifest.input.contractProfile +
      '): ' +
      imported +
      ' canonical rows, ' +
      manifest.manual.length +
      ' MANUAL, ' +
      manifest.warnings.length +
      ' warnings.\n'
  );
  for (const line of repairSummaryLines(manifest.repairs)) {
    process.stdout.write(line + '\n');
  }
  process.stdout.write('Output: ' + parsed.outputDir + '\n');
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((error: unknown) => {
    const message =
      error instanceof Error ? error.message : 'Unknown migration error';
    process.stderr.write('Rails transform failed: ' + message + '\n');
    process.exitCode = 1;
  });
}
