/**
 * Refresh of the Cloudflare copy (scripts/shadow/REFRESH-CLOUDFLARE.md): the
 * staging kit with a stand-in for wrangler. Nothing reaches the network.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertStagingConfig,
  parseJsonc,
  refreshConfig,
  stagingNames,
} from '../../scripts/staging/guards.js';

const ROOT = resolve(__dirname, '../..');
const ACCOUNT = 'a'.repeat(32);
const DAY = '20270115';
const DB = 'terrastories-staging-db-' + DAY;
const BUCKET = 'terrastories-staging-media-' + DAY;
const uuid = (digit: string) =>
  `${digit.repeat(8)}-1111-4111-8111-111111111111`;
const OLD_ID = uuid('a');
const NEW_ID = uuid('b');

const base = () =>
  readFileSync(join(ROOT, 'wrangler.jsonc'), 'utf8')
    .replace('REPLACE-WITH-STAGING-D1-ID', OLD_ID)
    .replace('REPLACE-WITH-SUBDOMAIN', 'example');
const listed = JSON.stringify([
  { name: 'terrastories-staging-db', uuid: OLD_ID },
  { name: DB, uuid: NEW_ID },
]);

/** A copy of the kit, because it writes files beside wrangler.jsonc. */
function kit() {
  const dir = mkdtempSync(join(tmpdir(), 'staging-refresh-'));
  for (const path of ['scripts/staging', 'src/db/migrations', 'package.json'])
    cpSync(join(ROOT, path), join(dir, path), { recursive: true });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  writeFileSync(join(dir, 'wrangler.jsonc'), base());
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'calls');
  writeFileSync(log, '');
  // "d1 create" and "r2 bucket create" make the next list show the name.
  writeFileSync(
    join(bin, 'npx'),
    `#!/usr/bin/env bash
case "$*" in
  *tsx*) shift; shift; exec "${ROOT}/node_modules/.bin/tsx" "$@" ;;
esac
echo "$*" >> "${log}"
case "$*" in
  *whoami*) echo "Account ${ACCOUNT}" ;;
  *"d1 create"*) touch "${dir}/d1" ;;
  *"r2 bucket create"*) echo "name:  $5" >> "${dir}/r2" ;;
  *"d1 list"*) if [ -e "${dir}/d1" ]; then echo '${listed}'; else echo '[]'; fi ;;
  *"r2 bucket list"*) cat "${dir}/r2" 2>/dev/null ;;
  *"d1 export"*) while [ "$1" != --output ]; do shift; done; echo x > "$2" ;;
  *"d1 info"*) echo '{"database_size":1000}' ;;
  *"cors list"*) printf 'allowed_origins:  https://app.example.org\nallowed_methods:  PUT\nallowed_headers:  x-amz-content-sha256, content-type\nexposed_headers:  ETag\nmax_age_seconds:  3600\n' ;;
  *"lifecycle list"*) printf 'name:  abort\nenabled:  Yes\nprefix:  (all prefixes)\naction:  Abort incomplete multipart uploads after 1 day\n' ;;
  *"r2 object get"*) echo "The specified key does not exist."; exit 1 ;;
esac
exit 0
`
  );
  writeFileSync(join(bin, 'npm'), '#!/usr/bin/env bash\nexit 0\n');
  for (const name of ['npx', 'npm']) chmodSync(join(bin, name), 0o755);
  const config = join(dir, `wrangler.refresh-${DAY}.jsonc`);
  const run = (script: string, ...args: string[]) => {
    writeFileSync(log, '');
    const { status, stdout, stderr } = spawnSync(
      'bash',
      ['scripts/staging/' + script, ...args],
      {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: bin + ':' + process.env.PATH,
          CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
          STAGING_FRONTEND_ORIGIN: 'https://app.example.org',
        },
      }
    );
    return {
      status,
      output: stdout + stderr,
      calls: readFileSync(log, 'utf8'),
    };
  };
  return { dir, config, run };
}

/** A dump with one community, and one more when asked for. */
function dump(dir: string, second = false) {
  const transform = join(dir, 'transform');
  const sql = join(dir, 'sql');
  mkdirSync(transform);
  mkdirSync(sql);
  writeFileSync(join(transform, 'manifest.json'), '{}');
  const row = (id: number, slug: string) =>
    `INSERT INTO communities (id, name, slug, created_at, updated_at) VALUES (${id}, 'ZZSECRET', '${slug}', 1, 1);\n`;
  writeFileSync(
    join(sql, '0001-communities.sql'),
    row(10, 'barbara') + (second ? row(11, 'other') : '')
  );
  writeFileSync(join(sql, 'verify.sql'), 'SELECT 1;');
  writeFileSync(
    join(sql, 'd1-import.json'),
    JSON.stringify({ files: ['0001-communities.sql'], verify: 'verify.sql' })
  );
  writeFileSync(join(sql, 'r2-upload-manifest.json'), '{"objects":[]}');
  writeFileSync(
    join(sql, '.transform-manifest.sha256'),
    createHash('sha256').update('{}').digest('hex')
  );
  return ['--transform-output', transform, '--sql-out', sql];
}
const FLAGS = ['--refresh', DAY];
const LOAD = [
  ...FLAGS,
  '--community',
  'barbara',
  '--r2-via-wrangler',
  '--apply',
];

describe('the config of a refresh', () => {
  it('differs from the base only in the database and the bucket', () => {
    const before = parseJsonc(base()) as Record<string, unknown>;
    const after = refreshConfig(before, DAY, listed);
    const text = JSON.stringify(after);
    expect(text).toContain(NEW_ID);
    expect(text).not.toContain(OLD_ID);
    expect(() => assertStagingConfig(after, 'free', DAY)).not.toThrow();
    expect(() => assertStagingConfig(after)).toThrow(/DB binding/);
    const { env } = before as { env: { staging: unknown } };
    expect(
      JSON.parse(
        text
          .replace(NEW_ID, OLD_ID)
          .replaceAll(DB, 'terrastories-staging-db')
          .replaceAll(BUCKET, 'terrastories-staging-media')
      )
    ).toEqual({ ...before, env: { staging: env.staging } });
  });

  it('is refused for a database that does not exist, or an unfinished base', () => {
    const config = parseJsonc(base());
    expect(() => refreshConfig(config, DAY, '[]')).toThrow(/refused/);
    const raw = parseJsonc(readFileSync(join(ROOT, 'wrangler.jsonc'), 'utf8'));
    expect(() => refreshConfig(raw, DAY, listed)).toThrow(/placeholder/);
    for (const name of ['1', '2027-01-15', 'latest', DAY + '-x'])
      expect(() => stagingNames(name)).toThrow(/YYYYMMDD/);
  });
});

describe('provision, load and switch', () => {
  it('goes to a new copy, and touches the old one in no step', () => {
    const { dir, config, run } = kit();
    const made = run('provision.sh', ...FLAGS, '--apply');
    expect(made.status, made.output).toBe(0);
    expect(made.calls).toContain('wrangler d1 create ' + DB);
    expect(made.calls).toContain('wrangler r2 bucket create ' + BUCKET);
    expect(made.calls).not.toContain('deploy');
    expect(readFileSync(config, 'utf8')).toContain(NEW_ID);

    const early = run('provision.sh', ...FLAGS, '--deploy', '--apply');
    expect(early.status).toBe(1);
    expect(early.output).toContain('not loaded and verified');
    expect(early.calls).not.toContain('deploy');

    const files = dump(dir);
    const loaded = run('load-community.sh', ...files, ...LOAD);
    expect(loaded.status, loaded.output).toBe(0);
    expect(loaded.output).toContain('one community only: 1 rows');
    const d1 = loaded.calls.split('\n').filter((c) => / d1 /.test(c));
    expect(d1.length).toBeGreaterThan(4);
    for (const call of d1) expect(call).toContain(DB + ' ');
    for (const call of d1) expect(call).toContain('--config ' + config);

    const again = run(
      'load-community.sh',
      ...files,
      ...LOAD,
      '--wipe-and-retry'
    );
    expect(again.status).toBe(1);
    expect(again.output).toContain('never loaded again');
    expect(again.calls).not.toContain('d1');

    const plan = run('provision.sh', ...FLAGS, '--deploy');
    expect(plan.status, plan.output).toBe(0);
    expect(plan.calls).not.toContain('deploy');
    const switched = run('provision.sh', ...FLAGS, '--deploy', '--apply');
    expect(switched.status, switched.output).toBe(0);
    expect(switched.calls).toContain(
      `wrangler deploy --env staging --config ${config}\n`
    );
    expect(switched.calls).not.toMatch(/create|cors set/);

    // Back to the copy from before the first refresh.
    const back = run('provision.sh', '--apply');
    expect(back.status, back.output).toBe(0);
    expect(back.calls).toContain(
      `wrangler deploy --env staging --config ${join(dir, 'wrangler.jsonc')}\n`
    );
  }, 180_000);

  it('uploads nothing when the dump holds another community', () => {
    const { dir, config, run } = kit();
    expect(run('provision.sh', ...FLAGS, '--apply').status).toBe(0);
    const { status, output, calls } = run(
      'load-community.sh',
      ...dump(dir, true),
      ...LOAD
    );
    expect(status).toBe(1);
    expect(output).toContain('the dump holds 2 communities');
    expect(output).not.toContain('ZZSECRET');
    expect(calls).not.toMatch(/ d1 | r2 /);
    expect(existsSync(config + '.verified')).toBe(false);
  }, 60_000);

  it('refuses options that do not belong together', () => {
    const { dir, run } = kit();
    const files = dump(dir);
    for (const [script, args] of [
      ['provision.sh', ['--deploy']],
      ['provision.sh', ['--refresh', 'latest']],
      ['load-community.sh', [...files, '--community', 'barbara']],
      ['load-community.sh', [...files, ...FLAGS]],
      ['load-community.sh', [...files, ...LOAD]], // not provisioned
      ['load-community.sh', [...files, ...LOAD, '--skip-r2']],
    ] as const) {
      const { status, calls } = run(script, ...args);
      expect(status, args.join(' ')).toBe(1);
      expect(calls).toBe('');
    }
  }, 60_000);
});
