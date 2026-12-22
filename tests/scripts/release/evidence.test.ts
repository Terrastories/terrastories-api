import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DRILL_PROFILES,
  REQUIRED_CHECKS,
  buildEvidence,
  bundleSchema,
  main,
  type EvidenceOptions,
} from '../../../scripts/release/evidence.js';
import { scenarios as LOAD_SCENARIOS } from '../../../scripts/perf/scenarios/v1.js';

const OTHER = 'f'.repeat(40);
const DIGEST = `sha256:${'a'.repeat(64)}`;
const root = mkdtempSync(path.join(tmpdir(), 'evidence-'));
const repo = path.join(root, 'repo');
let commit = '';
let serial = 0;

const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();

function put(dir: string, name: string, value: unknown): string {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  writeFileSync(file, JSON.stringify(value));
  return file;
}

beforeAll(() => {
  for (const [folder, tag] of [
    ['migrations', '0001_lite'],
    ['migrations/postgres', '0001_pg'],
  ])
    put(path.join(repo, 'src/db', folder!, 'meta'), '_journal.json', {
      entries: [{ tag }],
    });
  git('init', '-q');
  git('add', '.');
  git(
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.test',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'init',
    '--no-verify'
  );
  commit = git('rev-parse', 'HEAD');
});

const checkRuns = (sha = commit) => ({
  total_count: REQUIRED_CHECKS.length as number,
  check_runs: REQUIRED_CHECKS.map((name: string, id) => ({
    id,
    name,
    status: 'completed',
    conclusion: 'success' as string,
    head_sha: sha,
  })),
});

const scenario = {
  name: 'public-read',
  unexpectedErrorRate: 0,
  duration: { p50: 1, p95: 2, p99: 3 },
};
const allScenarios = LOAD_SCENARIOS.map(({ name }) => ({ ...scenario, name }));

const sbomFor = (sha: string) => ({
  spdxVersion: 'SPDX-2.3',
  packages: [{ SPDXID: 'SPDXRef-root', versionInfo: `ci-${sha}` }],
  relationships: [
    {
      spdxElementId: 'SPDXRef-DOCUMENT',
      relationshipType: 'DESCRIBES',
      relatedSpdxElement: 'SPDXRef-root',
    },
  ],
});

const loadReport = (profile: string, over: object = {}) => ({
  profile,
  gitSha: commit,
  treeClean: true,
  scenarios: allScenarios,
  breaches: [],
  advisories: [],
  cleanupFailures: [],
  ...over,
});

const save = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value));

/** A complete, passing set of inputs for `sha`, outside the repository. */
function inputs(sha = commit): EvidenceOptions {
  const dir = path.join(root, `in-${serial++}`);
  const drillDir = path.join(dir, 'drills');
  for (const profile of DRILL_PROFILES)
    put(drillDir, `restore-drill-${profile}.json`, {
      profile,
      commit: sha,
      treeClean: true,
      schema: {
        latestTag: profile.startsWith('postgres') ? '0001_pg' : '0001_lite',
      },
    });
  const load = (profile: string) =>
    put(dir, `load-${profile}.json`, {
      profile,
      gitSha: sha,
      treeClean: true,
      scenarios: allScenarios,
      breaches: [],
      advisories: [],
      cleanupFailures: [],
    });
  return {
    repoRoot: repo,
    drillDir,
    loadSqlite: load('node-sqlite'),
    loadPostgres: load('node-postgresql'),
    imageEvidence: put(dir, 'release-evidence.json', {
      source_sha: sha,
      image_digest: DIGEST,
      image_archive_sha256: DIGEST,
    }),
    sbom: put(dir, 'release-sbom.spdx.json', sbomFor(sha)),
    vulnerabilities: put(dir, 'release-vulnerabilities.json', {
      ArtifactName: `terrastories-api:ci-${sha}`,
      Results: [{}],
    }),
    ciChecks: put(dir, 'checks.json', checkRuns(sha)),
  };
}

const item = (options: EvidenceOptions, id: string) =>
  buildEvidence(options).items.find((entry) => entry.id === id)!;

describe('release evidence bundle', () => {
  it('is releasable and schema-valid when all evidence matches', () => {
    const bundle = buildEvidence(inputs());
    expect(bundleSchema.parse(bundle)).toEqual(bundle);
    expect(bundle.items.filter((i) => i.status !== 'present')).toEqual([]);
    expect(bundle).toMatchObject({
      commit,
      treeClean: true,
      releasable: true,
    });
    expect(item(inputs(), 'migration:postgresql').details?.head).toBe(
      '0001_pg'
    );
    expect(JSON.stringify(bundle)).not.toContain(root);
  });

  it('reports missing evidence as unavailable, never present', () => {
    const bundle = buildEvidence({ repoRoot: repo });
    const local = ['tree', 'migration:sqlite', 'migration:postgresql'];
    for (const entry of bundle.items.filter((i) => !local.includes(i.id))) {
      expect(entry.status).toBe('unavailable');
      expect(entry.reason).toBeTruthy();
    }
    expect(bundle.releasable).toBe(false);
    const gone = { ...inputs(), sbom: path.join(root, 'nope.json') };
    expect(item(gone, 'sbom')).toMatchObject({
      status: 'unavailable',
      source: 'nope.json',
    });
  });

  it('refuses evidence from another commit', () => {
    const stale = buildEvidence({ ...inputs(OTHER), commit });
    const external = stale.items.filter(
      (i) => i.id !== 'tree' && !i.id.startsWith('migration:')
    );
    for (const entry of external)
      expect(entry).toMatchObject({ status: 'failed', commitMismatch: true });
    expect(stale.releasable).toBe(false);
  });

  it('does not accept evidence that names no commit', () => {
    const options = inputs();
    put(options.drillDir!, 'restore-drill-d1.json', { profile: 'd1' });
    writeFileSync(
      options.sbom!,
      JSON.stringify({ spdxVersion: 'SPDX-2.3', packages: [{}] })
    );
    expect(item(options, 'restore-drill:d1').status).toBe('unavailable');
    expect(item(options, 'sbom').status).toBe('unavailable');
  });

  it('keeps a failed check failed even beside a successful rerun', () => {
    const options = inputs();
    const runs = checkRuns();
    runs.check_runs.unshift({
      ...runs.check_runs[0]!,
      id: 100,
      conclusion: 'failure',
    });
    runs.check_runs.push({
      ...runs.check_runs[1]!,
      id: 101,
      name: 'optional',
      conclusion: 'timed_out',
    });
    runs.total_count = runs.check_runs.length;
    writeFileSync(options.ciChecks!, JSON.stringify([runs]));
    expect(item(options, `ci:${REQUIRED_CHECKS[0]}`).status).toBe('failed');
    expect(item(options, 'ci:optional')).toMatchObject({
      status: 'failed',
      required: false,
    });
  });

  it('does not count skipped or unfinished required checks', () => {
    const options = inputs();
    const runs = checkRuns();
    runs.check_runs[0]!.conclusion = 'skipped';
    runs.check_runs[1]!.status = 'in_progress';
    writeFileSync(options.ciChecks!, JSON.stringify(runs));
    for (const name of REQUIRED_CHECKS.slice(0, 2))
      expect(item(options, `ci:${name}`).status).toBe('unavailable');
  });

  it('fails vulnerable scans, breached load runs and stale drills', () => {
    const options = inputs();
    writeFileSync(
      options.vulnerabilities!,
      JSON.stringify({
        ArtifactName: `terrastories-api:ci-${commit}`,
        Results: [{ Vulnerabilities: [{ Severity: 'CRITICAL' }] }],
      })
    );
    save(options.loadSqlite!, loadReport('node-sqlite', { breaches: [{}] }));
    put(options.drillDir!, 'restore-drill-postgres.json', {
      profile: 'postgres',
      commit,
      treeClean: true,
      schema: { latestTag: '0000_old' },
    });
    for (const id of [
      'vulnerability-scan',
      'load:node-sqlite',
      'restore-drill:postgres',
    ])
      expect(item(options, id).status).toBe('failed');
  });

  it('exits non-zero only under --strict', () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const out = path.join(root, 'bundle.json');
    const good = inputs();
    const flags = [
      ['--out', out],
      ['--drill-dir', good.drillDir!],
      ['--load-sqlite', good.loadSqlite!],
      ['--load-postgres', good.loadPostgres!],
      ['--image-evidence', good.imageEvidence!],
      ['--sbom', good.sbom!],
      ['--vulnerabilities', good.vulnerabilities!],
      ['--ci-checks', good.ciChecks!],
    ].flat();
    expect(main([...flags, '--strict'], repo)).toBe(0);
    expect(main(['--out', out], repo)).toBe(0);
    expect(main(['--out', out, '--strict'], repo)).toBe(1);
    expect(
      bundleSchema.parse(JSON.parse(readFileSync(out, 'utf8'))).releasable
    ).toBe(false);
    expect(main(['--commit', 'not-a-commit'], repo)).toBe(2);
    stderr.mockRestore();
  });

  it('marks a dirty tree as failed', () => {
    const options = inputs();
    const stray = path.join(repo, 'stray.txt');
    writeFileSync(stray, 'x');
    try {
      expect(buildEvidence(options).treeClean).toBe(false);
      expect(item(options, 'tree').status).toBe('failed');
    } finally {
      // Commit-independent cleanup: move it out of the checkout.
      execFileSync('mv', [stray, path.join(root, 'stray.txt')]);
    }
  });

  it('judges load scenarios itself, not only breaches', () => {
    const options = inputs();
    const load = (over: object) => {
      save(options.loadPostgres!, loadReport('node-postgresql', over));
      return item(options, 'load:node-postgresql');
    };
    expect(
      load({
        scenarios: allScenarios.map((s) => ({ ...s, unexpectedErrorRate: 1 })),
      }).reason
    ).toBe('requests failed unexpectedly');
    for (const bad of [
      {},
      { ...scenario, duration: null },
      { ...scenario, unexpectedErrorRate: '0' },
    ])
      expect(load({ scenarios: [...allScenarios, bad] }).status).toBe('failed');
    expect(load({}).details?.latencyThresholdsEnforced).toBe(false);
    expect(
      item(options, 'load:node-sqlite').details?.latencyThresholdsEnforced
    ).toBe(true);
    expect(load({ treeClean: undefined }).status).toBe('unavailable');
    expect(load({ treeClean: false }).status).toBe('failed');
  });

  it('fails a load report with cleanup failures, without copying them', () => {
    const options = inputs();
    for (const cleanupFailures of [
      ['media directory "/home/someone/media" may be left behind'],
      undefined,
      'perf_db_secret may be left behind',
    ]) {
      save(options.loadSqlite!, loadReport('node-sqlite', { cleanupFailures }));
      const bundle = buildEvidence(options);
      expect(
        bundle.items.find((i) => i.id === 'load:node-sqlite')
      ).toMatchObject({
        status: 'failed',
        reason: 'cleanup failed after the load',
      });
      expect(JSON.stringify(bundle)).not.toContain('left behind');
    }
  });

  it('fails a load report that lacks any scenario', () => {
    const options = inputs();
    for (const { name } of LOAD_SCENARIOS) {
      save(
        options.loadSqlite!,
        loadReport('node-sqlite', {
          scenarios: allScenarios.filter((s) => s.name !== name),
        })
      );
      expect(item(options, 'load:node-sqlite')).toMatchObject({
        status: 'failed',
        reason: 'report lacks a load scenario',
      });
    }
  });

  it('counts load advisories without blocking on them', () => {
    const options = inputs();
    save(
      options.loadSqlite!,
      loadReport('node-sqlite', { advisories: [{}, {}] })
    );
    expect(item(options, 'load:node-sqlite')).toMatchObject({
      status: 'present',
      details: { advisories: 2 },
    });
  });

  it('distrusts check runs that are truncated or uncounted', () => {
    const options = inputs();
    const full = checkRuns();
    for (const response of [
      { ...full, total_count: full.total_count + 1 },
      { check_runs: full.check_runs },
      [{ ...full, total_count: full.total_count + 1 }, full],
    ]) {
      save(options.ciChecks!, response);
      const ci = buildEvidence(options).items.filter((i) =>
        i.id.startsWith('ci:')
      );
      expect(ci.map((i) => i.status)).toEqual(
        REQUIRED_CHECKS.map(() => 'unavailable')
      );
    }
    const half = (from: number, to?: number) => ({
      total_count: full.total_count,
      check_runs: full.check_runs.slice(from, to),
    });
    save(options.ciChecks!, [half(0, 5), half(5)]);
    expect(buildEvidence(options).releasable).toBe(true);
  });

  it('binds the scan and SBOM to the image, not to any mention', () => {
    const options = inputs();
    save(options.vulnerabilities!, {
      ArtifactName: 'some-other-image',
      Metadata: { note: `ci-${commit}` },
      Results: [{}],
    });
    save(options.sbom!, {
      ...sbomFor(commit),
      packages: [
        { SPDXID: 'SPDXRef-root', versionInfo: 'latest' },
        { SPDXID: 'SPDXRef-dep', versionInfo: `ci-${commit}` },
      ],
    });
    expect(item(options, 'vulnerability-scan').status).toBe('unavailable');
    expect(item(options, 'sbom').status).toBe('unavailable');
    save(options.sbom!, {
      ...sbomFor(commit),
      packages: [
        {
          SPDXID: 'SPDXRef-root',
          externalRefs: [
            {
              referenceLocator: `pkg:oci/terrastories-api@sha256%3Aaa?arch=amd64&tag=ci-${commit}`,
            },
          ],
        },
      ],
    });
    expect(item(options, 'sbom').status).toBe('present');
    expect(item(inputs(), 'vulnerability-scan').details).toEqual({
      highOrCritical: 0,
    });
  });

  it('blocks on a failed check that is not in the required list', () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const options = inputs();
    const name = 'Secret scan merged-main regression';
    const runs = checkRuns();
    runs.check_runs.push({
      ...runs.check_runs[0]!,
      id: 100,
      name,
      conclusion: 'failure',
    });
    runs.total_count++;
    save(options.ciChecks!, runs);
    const bundle = buildEvidence(options);
    expect(bundle.releasable).toBe(false);
    expect(
      bundle.items.filter((i) => i.status !== 'present').map((i) => i.id)
    ).toEqual([`ci:${name}`]);
    const flags = [
      ['--out', path.join(root, 'failed.json')],
      ['--drill-dir', options.drillDir!],
      ['--load-sqlite', options.loadSqlite!],
      ['--load-postgres', options.loadPostgres!],
      ['--image-evidence', options.imageEvidence!],
      ['--sbom', options.sbom!],
      ['--vulnerabilities', options.vulnerabilities!],
      ['--ci-checks', options.ciChecks!],
    ].flat();
    expect(main([...flags, '--strict'], repo)).toBe(1);
    expect(stderr.mock.calls.join('')).toContain(`failed=ci:${name}`);
    // A skipped check that is not required still does not block.
    runs.check_runs.at(-1)!.conclusion = 'skipped';
    save(options.ciChecks!, runs);
    expect(main([...flags, '--strict'], repo)).toBe(0);
    stderr.mockRestore();
  });

  it('runs when called through an absolute symlinked path', () => {
    const link = path.join(root, 'linked-release');
    symlinkSync(path.join(process.cwd(), 'scripts/release'), link);
    const run = spawnSync(
      process.execPath,
      ['--import', 'tsx', path.join(link, 'evidence.ts'), '--commit', 'nope'],
      { encoding: 'utf8' }
    );
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('could not produce a bundle');
  }, 30_000);

  it('requires only checks that the workflows define', () => {
    const dir = path.join(process.cwd(), '.github/workflows');
    const workflows = readdirSync(dir)
      .map((name) => readFileSync(path.join(dir, name), 'utf8'))
      .join('\n');
    for (const name of REQUIRED_CHECKS)
      expect(workflows).toContain(
        name.startsWith('test (') ? 'node-version: [' : `name: ${name}`
      );
  });
});
