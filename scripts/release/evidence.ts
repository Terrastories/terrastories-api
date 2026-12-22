/**
 * Release evidence bundle for one commit (#147).
 *
 *   npx tsx scripts/release/evidence.ts --commit <sha> --out <file> [--strict] ...
 *
 * See docs/CUTOVER-RUNBOOK.md section 6 for the exact command. Every item is
 * `present`, `unavailable` (with a reason) or `failed`; missing evidence is
 * never reported as passed. The bundle carries only digests, counts, check
 * names and repo-relative paths or file names: no report bodies, no
 * vulnerability text, no error messages, no absolute paths.
 *
 * Read-only: it runs local `git` and, only with `--gh`, one `gh api` GET.
 * Exit status: 0, or 1 in `--strict` when the bundle is not releasable, or 2
 * when the bundle could not be produced.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { scenarios as LOAD_SCENARIOS } from '../perf/scenarios/v1.js';
import { THRESHOLDS } from '../perf/thresholds.js';

export const EVIDENCE_SCHEMA_VERSION = 1;

/** Job names from .github/workflows that must have succeeded for the commit. */
export const REQUIRED_CHECKS = [
  'test (22.x)',
  'test (26.x)',
  'Minimum Node runtime smoke',
  'V2 data sovereignty gate',
  'Database gate (SQLite/D1-compatible)',
  'Database gate (PostgreSQL 13)',
  'Restore drills (SQLite, D1, PostgreSQL 13)',
  'Persona QA gate (SQLite)',
  'Persona QA gate (PostgreSQL 13)',
  'Persona QA gate (Workers D1)',
  'Secret scan',
  'Production image evidence',
  'Release artifact provenance',
] as const;

export const DRILL_PROFILES = [
  'sqlite',
  'd1',
  'postgres',
  'postgres-media',
] as const;

const JOURNALS = {
  sqlite: 'src/db/migrations/meta/_journal.json',
  postgresql: 'src/db/migrations/postgres/meta/_journal.json',
} as const;

const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

const itemSchema = z
  .strictObject({
    id: z.string(),
    required: z.boolean(),
    status: z.enum(['present', 'unavailable', 'failed']),
    reason: z.string().optional(),
    source: z.string().optional(),
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    commitMismatch: z.literal(true).optional(),
    details: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .optional(),
  })
  .refine((item) => item.status === 'present' || Boolean(item.reason), {
    message: 'a non-present item needs a reason',
  });

export const bundleSchema = z.strictObject({
  schemaVersion: z.literal(EVIDENCE_SCHEMA_VERSION),
  generatedAt: z.iso.datetime(),
  commit: z.string().regex(SHA),
  /** Whether the checkout that produced the bundle had no local changes. */
  treeClean: z.boolean(),
  releasable: z.boolean(),
  items: z.array(itemSchema),
});

export type EvidenceItem = z.infer<typeof itemSchema>;
export type EvidenceBundle = z.infer<typeof bundleSchema>;

export interface EvidenceOptions {
  repoRoot: string;
  commit?: string;
  imageEvidence?: string;
  sbom?: string;
  vulnerabilities?: string;
  drillDir?: string;
  loadSqlite?: string;
  loadPostgres?: string;
  ciChecks?: string;
  /** Fetch check runs with `gh` when `ciChecks` is not given. */
  gh?: boolean;
}

type Outcome = Omit<EvidenceItem, 'id' | 'required'>;

const unavailable = (reason: string): Outcome => ({
  status: 'unavailable',
  reason,
});

function git(repoRoot: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
}

const sha256 = (bytes: Buffer | string) =>
  createHash('sha256').update(bytes).digest('hex');

/** Repo-relative inside the checkout, the bare file name outside it. */
function sourceName(repoRoot: string, file: string): string {
  const relative = path.relative(repoRoot, path.resolve(file));
  return relative.startsWith('..') || path.isAbsolute(relative)
    ? path.basename(file)
    : relative;
}

/** A commit other than the bundle's is refused, whatever the content says. */
function otherCommit(found: string): Outcome {
  return {
    status: 'failed',
    reason: SHA.test(found)
      ? `evidence belongs to another commit (${found})`
      : 'evidence belongs to another commit',
    commitMismatch: true,
  };
}

/** Read a JSON evidence file; every outcome carries its source and digest. */
function fromFile(
  repoRoot: string,
  file: string | undefined,
  judge: (json: any, text: string) => Outcome
): Outcome {
  if (!file) return unavailable('no input file was given');
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch {
    return {
      ...unavailable('input file is missing or unreadable'),
      source: sourceName(repoRoot, file),
    };
  }
  const origin = {
    source: sourceName(repoRoot, file),
    sha256: sha256(bytes),
  };
  try {
    const text = bytes.toString('utf8');
    return { ...judge(JSON.parse(text), text), ...origin };
  } catch {
    return {
      status: 'failed',
      reason: 'input file is not the expected JSON',
      ...origin,
    };
  }
}

/** release-evidence.json as written by .github/workflows/supply-chain.yml. */
function judgeImage(commit: string) {
  return (json: any): Outcome => {
    if (typeof json.source_sha !== 'string')
      return unavailable('image evidence does not record a commit');
    if (json.source_sha !== commit) return otherCommit(json.source_sha);
    if (!DIGEST.test(json.image_digest))
      return { status: 'failed', reason: 'no valid image digest' };
    return {
      status: 'present',
      details: {
        imageDigest: json.image_digest,
        ...(DIGEST.test(json.image_archive_sha256)
          ? { imageArchiveSha256: json.image_archive_sha256 }
          : {}),
      },
    };
  };
}

/** CI builds, scans and lists `terrastories-api:ci-<sha>`. */
const IMAGE_NAME = 'terrastories-api';
const CI_TAG = /^ci-([0-9a-f]{40})$/;

/** The image tag must name this commit; a mention elsewhere does not count. */
function imageTagProblem(commit: string, tags: unknown[]): Outcome | undefined {
  const shas = tags.flatMap((tag) =>
    typeof tag === 'string' ? (CI_TAG.exec(tag)?.[1] ?? []) : []
  );
  const other = shas.find((sha) => sha !== commit);
  if (other) return otherCommit(other);
  if (shas.length === 0)
    return unavailable('file does not name the ci-<sha> image it describes');
  return undefined;
}

/** versionInfo and purl tag of the package(s) the SPDX document describes. */
function sbomRootTags(json: any): unknown[] {
  const roots = new Set<unknown>(json.documentDescribes ?? []);
  for (const relation of json.relationships ?? [])
    if (
      relation?.relationshipType === 'DESCRIBES' &&
      relation.spdxElementId === 'SPDXRef-DOCUMENT'
    )
      roots.add(relation.relatedSpdxElement);
  return json.packages
    .filter((entry: any) => roots.has(entry?.SPDXID))
    .flatMap((entry: any) => [
      entry.versionInfo,
      ...(entry.externalRefs ?? []).map((ref: any) => {
        const locator = String(ref?.referenceLocator);
        if (!locator.startsWith('pkg:')) return undefined;
        const query = locator.split('#')[0]!.split('?')[1];
        return new URLSearchParams(query).get('tag');
      }),
    ]);
}

function judgeSbom(commit: string) {
  return (json: any): Outcome => {
    if (typeof json.spdxVersion !== 'string' || !Array.isArray(json.packages))
      return { status: 'failed', reason: 'not an SPDX SBOM' };
    if (json.packages.length === 0)
      return { status: 'failed', reason: 'SBOM lists no packages' };
    return (
      imageTagProblem(commit, sbomRootTags(json)) ?? {
        status: 'present',
        details: { packages: json.packages.length },
      }
    );
  };
}

/**
 * Trivy JSON. CI's policy: any HIGH or CRITICAL finding blocks. The workflow
 * filters the report to those severities, so no other count is known.
 */
function judgeVulnerabilities(commit: string) {
  return (json: any): Outcome => {
    if (!Array.isArray(json.Results) || json.Results.length === 0)
      return unavailable('report has no scan results');
    const name = String(json.ArtifactName);
    const prefix = `${IMAGE_NAME}:`;
    const problem = imageTagProblem(commit, [
      name.startsWith(prefix) ? name.slice(prefix.length) : undefined,
    ]);
    if (problem) return problem;
    const blocking = json.Results.flatMap(
      (result: any) => result.Vulnerabilities ?? []
    ).filter((v: any) => ['HIGH', 'CRITICAL'].includes(v.Severity)).length;
    const details = { highOrCritical: blocking };
    return blocking > 0
      ? {
          status: 'failed',
          reason: `${blocking} HIGH or CRITICAL finding(s)`,
          details,
        }
      : { status: 'present', details };
  };
}

/** restore-drill-<profile>.json from tests/drills (writeDrillReport). */
function judgeDrill(commit: string, profile: string, head?: string) {
  return (json: any): Outcome => {
    if (json.profile !== profile)
      return { status: 'failed', reason: 'report is for another profile' };
    if (typeof json.commit !== 'string' || !SHA.test(json.commit))
      return unavailable('report does not record a commit');
    if (json.commit !== commit) return otherCommit(json.commit);
    if (json.treeClean !== true)
      return { status: 'failed', reason: 'drill ran on a modified tree' };
    if (!head || json.schema?.latestTag !== head)
      return {
        status: 'failed',
        reason: 'drill did not exercise the migration head of this commit',
      };
    return { status: 'present', details: { migration: head } };
  };
}

const milliseconds = z.number().min(0);
const scenarioSchema = z.object({
  name: z.string(),
  unexpectedErrorRate: z.number().min(0).max(1),
  duration: z.object({
    p50: milliseconds,
    p95: milliseconds,
    p99: milliseconds,
  }),
});

/** The report scripts/perf/load.ts prints. */
function judgeLoad(commit: string, profile: string) {
  return (json: any): Outcome => {
    if (json.profile !== profile)
      return { status: 'failed', reason: 'report is for another profile' };
    if (typeof json.gitSha !== 'string' || !SHA.test(json.gitSha))
      return unavailable('report does not record a commit');
    if (json.gitSha !== commit) return otherCommit(json.gitSha);
    if (typeof json.treeClean !== 'boolean')
      return unavailable('report does not record whether the tree was clean');
    if (!json.treeClean)
      return { status: 'failed', reason: 'load ran on a modified tree' };
    const scenarios = z.array(scenarioSchema).min(1).safeParse(json.scenarios);
    if (!scenarios.success)
      return {
        status: 'failed',
        reason: 'report has no scenarios or a malformed one',
      };
    const ran = new Set(scenarios.data.map((scenario) => scenario.name));
    if (LOAD_SCENARIOS.some((scenario) => !ran.has(scenario.name)))
      return { status: 'failed', reason: 'report lacks a load scenario' };
    // The raw entries carry paths and database names: never copy them.
    if (!Array.isArray(json.cleanupFailures) || json.cleanupFailures.length > 0)
      return { status: 'failed', reason: 'cleanup failed after the load' };
    if (!Array.isArray(json.advisories))
      return { status: 'failed', reason: 'report does not list advisories' };
    if (scenarios.data.some((scenario) => scenario.unexpectedErrorRate > 0))
      return { status: 'failed', reason: 'requests failed unexpectedly' };
    if (!Array.isArray(json.breaches) || json.breaches.length > 0)
      return { status: 'failed', reason: 'load thresholds were breached' };
    return {
      status: 'present',
      details: {
        scenarios: scenarios.data.length,
        inProcess: true,
        advisories: json.advisories.length,
        latencyThresholdsEnforced: THRESHOLDS.some(
          (row) => row.profile === profile && row.enforced && row.p95Ms !== null
        ),
      },
    };
  };
}

const checkName = (name: unknown) =>
  typeof name === 'string' && /^[\w .,()<>:/-]{1,100}$/.test(name)
    ? name.replaceAll('/', ' / ')
    : 'unnamed check';

/**
 * One item per check run name. Accepts the check-runs API response, or the
 * array of pages `gh api --paginate --slurp` prints.
 */
function ciItems(
  commit: string,
  json: any,
  origin: { source: string; sha256?: string }
): EvidenceItem[] {
  const runs: any[] = (Array.isArray(json) ? json : [json]).flatMap((page) => {
    if (!Array.isArray(page?.check_runs)) throw new Error('not check runs');
    return page.check_runs;
  });
  const names = new Set<string>([
    ...REQUIRED_CHECKS,
    ...runs.map((run) => String(run.name)),
  ]);
  // A truncated response could hide a failure, so none of it is trusted.
  const totals: unknown[] = (Array.isArray(json) ? json : [json]).map(
    (page) => page.total_count
  );
  const present = new Set(
    runs.flatMap((run) => (Number.isInteger(run.id) ? [run.id] : []))
  ).size;
  const complete =
    totals.length > 0 &&
    totals.every(
      (total) => Number.isInteger(total) && present >= (total as number)
    );
  return [...names].map((name) => {
    const required = (REQUIRED_CHECKS as readonly string[]).includes(name);
    const item = (outcome: Outcome): EvidenceItem => ({
      id: `ci:${required ? name : checkName(name)}`,
      required,
      ...outcome,
      ...origin,
    });
    if (!complete)
      return item(
        unavailable('CI results are incomplete: fewer runs than total_count')
      );
    const same = runs.filter((run) => String(run.name) === name);
    if (same.length === 0)
      return item(unavailable('no run of this check was reported'));
    const foreign = same.find((run) => run.head_sha !== commit);
    if (foreign) return item(otherCommit(String(foreign.head_sha)));
    // Duplicated names: a failure wins over a success, so it cannot be hidden.
    const failed = same.find(
      (run) =>
        run.status === 'completed' &&
        !['success', 'skipped', 'neutral'].includes(run.conclusion)
    );
    if (failed)
      return item({
        status: 'failed',
        reason: `check concluded ${checkName(failed.conclusion)}`,
      });
    if (same.some((run) => run.status !== 'completed'))
      return item(unavailable('check has not completed'));
    if (same.some((run) => run.conclusion !== 'success'))
      return item(unavailable('check was skipped or neutral'));
    return item({ status: 'present', details: { conclusion: 'success' } });
  });
}

function collectCi(commit: string, options: EvidenceOptions): EvidenceItem[] {
  const missing = (reason: string, source?: string): EvidenceItem[] =>
    REQUIRED_CHECKS.map((name) => ({
      id: `ci:${name}`,
      required: true,
      ...unavailable(reason),
      ...(source ? { source } : {}),
    }));
  let text: string;
  let source: string;
  if (options.ciChecks) {
    source = sourceName(options.repoRoot, options.ciChecks);
    try {
      text = readFileSync(options.ciChecks, 'utf8');
    } catch {
      return missing('CI results file is missing or unreadable', source);
    }
  } else if (options.gh) {
    source = 'gh api check-runs';
    try {
      text = execFileSync(
        'gh',
        [
          'api',
          '--method',
          'GET',
          '--paginate',
          '--slurp',
          `repos/{owner}/{repo}/commits/${commit}/check-runs?per_page=100`,
        ],
        {
          cwd: options.repoRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: 16 * 1024 * 1024,
        }
      );
    } catch {
      return missing('gh could not read the check runs', source);
    }
  } else {
    return missing('no CI results were given (--ci-checks or --gh)');
  }
  try {
    return ciItems(commit, JSON.parse(text), { source, sha256: sha256(text) });
  } catch {
    return missing('CI results are not a check-runs response', source);
  }
}

/** Read from the commit itself, not from whatever is checked out. */
function migrationItem(
  repoRoot: string,
  commit: string,
  dialect: keyof typeof JOURNALS
): EvidenceItem {
  const id = `migration:${dialect}`;
  const source = JOURNALS[dialect];
  try {
    const text = git(repoRoot, ['show', `${commit}:${source}`]);
    const entries = JSON.parse(text).entries as Array<{ tag: string }>;
    const head = entries.at(-1)?.tag;
    if (!head || !/^\w+$/.test(head)) throw new Error('no head');
    return {
      id,
      required: true,
      status: 'present',
      source,
      sha256: sha256(text),
      details: { head, entries: entries.length },
    };
  } catch {
    return {
      id,
      required: true,
      ...unavailable('migration journal is not readable at this commit'),
      source,
    };
  }
}

export function buildEvidence(options: EvidenceOptions): EvidenceBundle {
  const { repoRoot } = options;
  const revision = (ref: string) =>
    git(repoRoot, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${ref}^{commit}`,
    ]).trim();
  const checkedOut = revision('HEAD');
  const commit = options.commit ? revision(options.commit) : checkedOut;
  const treeClean = git(repoRoot, ['status', '--porcelain']).trim() === '';

  const tree: Outcome =
    checkedOut !== commit
      ? unavailable('the checkout is at another commit')
      : treeClean
        ? { status: 'present' }
        : { status: 'failed', reason: 'the tree has local changes' };
  const file = (
    id: string,
    input: string | undefined,
    judge: (json: any, text: string) => Outcome
  ): EvidenceItem => ({
    id,
    required: true,
    ...fromFile(repoRoot, input, judge),
  });

  const migrations = (['sqlite', 'postgresql'] as const).map((dialect) =>
    migrationItem(repoRoot, commit, dialect)
  );
  const head = (dialect: 'sqlite' | 'postgresql') =>
    migrations.find((item) => item.id === `migration:${dialect}`)?.details
      ?.head as string | undefined;

  const items: EvidenceItem[] = [
    { id: 'tree', required: true, ...tree },
    file('image', options.imageEvidence, judgeImage(commit)),
    ...migrations,
    ...collectCi(commit, options),
    ...DRILL_PROFILES.map((profile) =>
      file(
        `restore-drill:${profile}`,
        options.drillDir &&
          path.join(options.drillDir, `restore-drill-${profile}.json`),
        judgeDrill(
          commit,
          profile,
          head(profile.startsWith('postgres') ? 'postgresql' : 'sqlite')
        )
      )
    ),
    file(
      'load:node-sqlite',
      options.loadSqlite,
      judgeLoad(commit, 'node-sqlite')
    ),
    file(
      'load:node-postgresql',
      options.loadPostgres,
      judgeLoad(commit, 'node-postgresql')
    ),
    file('sbom', options.sbom, judgeSbom(commit)),
    file(
      'vulnerability-scan',
      options.vulnerabilities,
      judgeVulnerabilities(commit)
    ),
  ];

  return bundleSchema.parse({
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    commit,
    treeClean,
    releasable: blockers(items).length === 0,
    items,
  });
}

/**
 * What makes `--strict` fail. Anything that failed blocks; `required` only
 * decides whether missing, unfinished or skipped evidence blocks too.
 */
export function blockers(items: EvidenceItem[]): EvidenceItem[] {
  return items.filter(
    (item) =>
      item.status === 'failed' || (item.required && item.status !== 'present')
  );
}

export function main(argv: string[], repoRoot = process.cwd()): number {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        commit: { type: 'string' },
        out: { type: 'string' },
        strict: { type: 'boolean', default: false },
        'image-evidence': { type: 'string' },
        sbom: { type: 'string' },
        vulnerabilities: { type: 'string' },
        'drill-dir': { type: 'string' },
        'load-sqlite': { type: 'string' },
        'load-postgres': { type: 'string' },
        'ci-checks': { type: 'string' },
        gh: { type: 'boolean', default: false },
      },
    });
    const bundle = buildEvidence({
      repoRoot,
      commit: values.commit,
      imageEvidence: values['image-evidence'],
      sbom: values.sbom,
      vulnerabilities: values.vulnerabilities,
      drillDir: values['drill-dir'],
      loadSqlite: values['load-sqlite'],
      loadPostgres: values['load-postgres'],
      ciChecks: values['ci-checks'],
      gh: values.gh,
    });
    const json = `${JSON.stringify(bundle, null, 2)}\n`;
    if (values.out) writeFileSync(values.out, json);
    else process.stdout.write(json);
    const blocking = blockers(bundle.items);
    const failed = bundle.items
      .filter((item) => item.status === 'failed')
      .map((item) => item.id);
    process.stderr.write(
      `release evidence: releasable=${bundle.releasable}, blocking=${blocking.length}, ` +
        `failed=${failed.join('; ') || 'none'}\n`
    );
    if (!values.strict) return 0;
    for (const item of blocking)
      process.stderr.write(`${item.id}: ${item.status}: ${item.reason}\n`);
    return blocking.length === 0 ? 0 : 1;
  } catch {
    // No error text: it can carry absolute paths.
    process.stderr.write(
      'release evidence: could not produce a bundle (check the flags, the commit and --out)\n'
    );
    return 2;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  process.exitCode = main(process.argv.slice(2));
}
