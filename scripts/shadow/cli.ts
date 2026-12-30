/**
 * npm run shadow:compare -- --v1 URL --v2 URL --community SLUG [--community …]
 *   --captured-at ISO_TIME --out FILE
 *
 * Exit 0: no unexplained difference; 1: differences, failed requests or
 * skipped communities; 2: the run did not happen or did not finish. Output
 * holds counts, route names, ids and field names only.
 */
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ROUTES, type Difference } from './compare.js';
import {
  crawl,
  RefusedError,
  storyRefs,
  type Report,
  type Where,
} from './crawl.js';

const USAGE =
  'usage: shadow:compare --v1 URL --v2 URL --community SLUG [--community SLUG] ' +
  '--captured-at ISO_TIME --out FILE [--summary FILE] [--media-origin URL] ' +
  '[--delay-ms N] [--timeout-ms N] [--page-size 1-100] [--media-samples N] ' +
  '[--filter-samples N] [--story SLUG:ID] [--mapbox-exposed SLUG] ' +
  '[--mapbox-hidden SLUG] [--v1-default-style URL]';

const where = (at: Where) =>
  ROUTES[at.route] +
  (at.community ? ` community#${at.community}` : '') +
  (at.id !== undefined ? ` id=${at.id}` : '');

/** One difference in words: step, kind, field path, query label and shapes. */
export const describe = (d: Difference) =>
  `${d.step} ${d.kind} ${d.path || '-'} ` +
  (d.query ? d.query + ' ' : '') +
  `(${d.v1.status ?? d.v1.type} / ${d.v2.status ?? d.v2.type})` +
  (d.reason ? ` rule=${d.reason}` : '');

/** A whole number option, or undefined when it is not given. */
export function integer(
  value: string | undefined,
  min: number,
  max: number,
  usage: string
): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max)
    throw new RefusedError(usage);
  return parsed;
}

/** What each community is stated to expose, by slug. */
export function exposure(
  exposed: string[] = [],
  hidden: string[] = [],
  usage: string
): Record<string, boolean> {
  if (exposed.some((slug) => hidden.includes(slug)))
    throw new RefusedError(usage);
  return Object.fromEntries([
    ...exposed.map((slug) => [slug, true]),
    ...hidden.map((slug) => [slug, false]),
  ]);
}

export function summarize(report: Report): string[] {
  const count = (verdict: string) =>
    report.records.filter((r) => r.verdict === verdict).length;
  const lines = [
    `requests: ${report.requests}, media checked: ${report.mediaChecked}`,
    `differences: allowed ${count('allowed')}, changed ${count('changed')}, unexplained ${count('unexplained')}`,
    `failures: ${report.failures.length}, skipped communities: ${report.skipped.length}`,
  ];
  // Lists repeat a text, so each is counted once, in its own answer.
  const cleaned = (route: string, path: string) =>
    new Set(
      report.records
        .filter(
          (r) =>
            r.reason === 'sanitizedHtml' && r.route === route && r.path === path
        )
        .map((r) => `${r.request.community} ${r.request.id}`)
    ).size;
  const all = report.records.filter((r) => r.reason === 'sanitizedHtml').length;
  if (all > 0)
    lines.push(
      `rule sanitizedHtml: ${all} differences, in the descriptions of ` +
        `${cleaned('story', 'data.desc')} stories, ` +
        `${cleaned('place', 'data.description')} places, ` +
        `${cleaned('community', 'data.description')} communities`
    );
  const groups = new Map<string, Report['records']>();
  for (const record of report.records) {
    const key = record.fingerprint + ' ' + record.verdict;
    const group = groups.get(key);
    if (group) group.push(record);
    else groups.set(key, [record]);
  }
  for (const [key, group] of [...groups].sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    const d = group[0]!;
    lines.push(
      `${key} count=${group.length} ${describe(d)} first: ${where(d.request)}`
    );
  }
  for (const { route, path, sampled, total } of report.media)
    lines.push(`media ${ROUTES[route]} ${path}: sampled ${sampled}/${total}`);
  lines.push(
    `media identity: ${report.identity.compared} files byte-compared, ${report.identity.unproven} not proven`,
    `mapbox exposure not stated: ${report.unstated} communities`,
    `listed by V1 but not compared: ${report.notPassed} communities`
  );
  for (const { community, count } of report.unlisted)
    lines.push(
      `coverage gap: ${count} stories not listed, community#${community}`
    );
  for (const failure of report.failures)
    lines.push(`failed ${failure.side} ${failure.code} ${where(failure)}`);
  for (const community of report.skipped)
    lines.push(`skipped community#${community}`);
  return lines;
}

export const passed = (report: Report) =>
  report.failures.length === 0 &&
  report.skipped.length === 0 &&
  report.records.every((r) => r.verdict !== 'unexplained');

export async function run(
  argv: string[],
  print: (line: string) => void = console.log
): Promise<number> {
  try {
    // parseArgs errors repeat the input, so they are not printed.
    const { values } = parseArgs({
      args: argv,
      options: {
        v1: { type: 'string' },
        v2: { type: 'string' },
        community: { type: 'string', multiple: true },
        'captured-at': { type: 'string' },
        out: { type: 'string' },
        summary: { type: 'string' },
        'media-origin': { type: 'string', multiple: true },
        'delay-ms': { type: 'string' },
        'timeout-ms': { type: 'string' },
        'page-size': { type: 'string' },
        'media-samples': { type: 'string' },
        'filter-samples': { type: 'string' },
        story: { type: 'string', multiple: true },
        'mapbox-exposed': { type: 'string', multiple: true },
        'mapbox-hidden': { type: 'string', multiple: true },
        'v1-default-style': { type: 'string' },
      },
    });
    const capturedAt = new Date(values['captured-at'] ?? '');
    const number = (value: string | undefined, min: number, max: number) =>
      integer(value, min, max, USAGE);
    if (
      !values.v1 ||
      !values.v2 ||
      !values.community?.length ||
      !values.out ||
      Number.isNaN(capturedAt.getTime())
    )
      throw new RefusedError(USAGE);
    const mapboxExposed = exposure(
      values['mapbox-exposed'],
      values['mapbox-hidden'],
      USAGE
    );
    if (Object.keys(mapboxExposed).some((s) => !values.community!.includes(s)))
      throw new RefusedError(
        'a --mapbox-exposed or --mapbox-hidden slug is not a --community'
      );
    const report = await crawl({
      mapboxExposed,
      v1DefaultStyle: values['v1-default-style'],
      mediaSamples: number(values['media-samples'], 0, 100_000),
      filterSamples: number(values['filter-samples'], 0, 100_000),
      v1: values.v1,
      v2: values.v2,
      communities: values.community,
      stories: storyRefs(values.story, values.community),
      capturedAt,
      mediaOrigins: values['media-origin'],
      delayMs: number(values['delay-ms'], 0, 60_000),
      timeoutMs: number(values['timeout-ms'], 1, 600_000),
      pageSize: number(values['page-size'], 1, 100),
    });
    await writeFile(
      values.out,
      report.records.map((r) => JSON.stringify(r) + '\n').join('')
    );
    // Only a finished comparison writes a summary; a refused or unfinished
    // run leaves any path given here untouched for the caller to truncate.
    if (values.summary)
      await writeFile(
        values.summary,
        JSON.stringify({
          failures: report.failures.length,
          skipped: report.skipped.length,
          unexplained: report.records.filter((r) => r.verdict === 'unexplained')
            .length,
        }) + '\n'
      );
    for (const line of summarize(report)) print(line);
    return passed(report) ? 0 : 1;
  } catch (error) {
    print(
      error instanceof RefusedError
        ? error.message
        : (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')
          ? USAGE
          : 'comparison did not finish'
    );
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await run(process.argv.slice(2));
