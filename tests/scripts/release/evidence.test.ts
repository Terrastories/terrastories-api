import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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
  check_runs: REQUIRED_CHECKS.map((name: string) => ({
    name,
    status: 'completed',
    conclusion: 'success' as string,
    head_sha: sha,
  })),
});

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
      scenarios: [{}],
      breaches: [],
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
    sbom: put(dir, 'release-sbom.spdx.json', {
      spdxVersion: 'SPDX-2.3',
      packages: [{ versionInfo: `ci-${sha}` }],
    }),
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
      conclusion: 'failure',
    });
    runs.check_runs.push({
      ...runs.check_runs[1]!,
      name: 'optional',
      conclusion: 'timed_out',
    });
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
    writeFileSync(
      options.loadSqlite!,
      JSON.stringify({
        profile: 'node-sqlite',
        gitSha: commit,
        scenarios: [{}],
        breaches: [{}],
      })
    );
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
