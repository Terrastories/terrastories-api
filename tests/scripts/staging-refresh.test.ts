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
  readdirSync,
  readFileSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertStagingConfig,
  parseJsonc,
  refreshConfig,
  stagingNames,
} from '../../scripts/staging/guards.js';
import { checkOneCommunity } from '../../scripts/staging/one-community.js';
import {
  ADDRESS as SERVED_AT,
  statusAnswer,
  viewAnswer,
  writeCopy,
} from './staging-served-copy.fixtures.js';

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
  // "d1 create" and "r2 bucket create" make the next list show the name. The
  // first staging database is there from the start: the base config names it.
  writeFileSync(
    join(bin, 'npx'),
    `#!/usr/bin/env bash
case "$*" in
  *tsx*) shift; shift; exec "${ROOT}/node_modules/.bin/tsx" "$@" ;;
esac
echo "$*" >> "${log}"
[ -z "\${CLOUDFLARE_ENV:-}" ] || echo "\$CLOUDFLARE_ENV" >> "${log}.env"
case "$*" in
  *whoami*) echo "Account ${ACCOUNT}" ;;
  *"d1 create"*) touch "${dir}/d1" ;;
  *"r2 bucket create"*) echo "name:  $5" >> "${dir}/r2" ;;
  *"d1 list"*) if [ -e "${dir}/d1" ]; then echo '${listed}'; else echo '[{"name":"terrastories-staging-db","uuid":"${OLD_ID}"}]'; fi ;;
  *"r2 bucket list"*) cat "${dir}/r2" 2>/dev/null ;;
  *"wrangler deploy "*) echo "output=\${WRANGLER_OUTPUT_FILE_PATH:-none}" >> "${log}" ;;
  *"deployments status"*) cat "${dir}/status" ;;
  *"versions view"*) cat "${dir}/view" ;;
  *"SELECT sha256"*) echo "npm notice" >&2; cat "${dir}/ledger" 2>/dev/null || { echo '{"error":{"text":"no such table: _rails_migration_load: SQLITE_ERROR"}}'; exit 1; } ;;
  *"SELECT file"*) cat "${dir}/applied" 2>/dev/null ;;
  *"d1 export"*) while [ "$1" != --output ]; do shift; done; echo x > "$2" ;;
  *"d1 info"*) printf '{"database_size":%s}' "$(cat "${dir}/size" 2>/dev/null || echo 1000)" ;;
  *"cors list"*) printf 'allowed_origins:  https://app.example.org\nallowed_methods:  PUT\nallowed_headers:  x-amz-content-sha256, content-type\nexposed_headers:  ETag\nmax_age_seconds:  3600\n' ;;
  *"lifecycle list"*) printf 'name:  abort\nenabled:  Yes\nprefix:  (all prefixes)\naction:  Abort incomplete multipart uploads after 1 day\n' ;;
  # Objects are kept per bucket, as in R2: a get answers from there, or not found.
  *"r2 object get"*) object="${dir}/r2-objects/$5"; while [ "$1" != --file ] && [ $# -gt 0 ]; do shift; done
    if [ -f "$object" ]; then cp "$object" "$2"; else echo "The specified key does not exist."; exit 1; fi ;;
  *"r2 object put"*) object="${dir}/r2-objects/$5"; while [ "$1" != --file ] && [ $# -gt 0 ]; do shift; done
    mkdir -p "$(dirname "$object")" && cp "$2" "$object" ;;
esac
exit 0
`
  );
  writeFileSync(
    join(bin, 'npm'),
    `#!/usr/bin/env bash
echo "npm $*" >> "${log}"
exit 0
`
  );
  for (const name of ['npx', 'npm']) chmodSync(join(bin, name), 0o755);
  const config = join(dir, `wrangler.refresh-${DAY}.jsonc`);
  const env: Record<string, string> = {};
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
          ...env,
        },
      }
    );
    return {
      status,
      output: stdout + stderr,
      calls: readFileSync(log, 'utf8'),
    };
  };
  return { dir, config, env, run };
}

/** One media file of the community, as a transform output holds it. */
const MEDIA_KEY = 'communities/10/photo.png';
const MEDIA = Buffer.from('the photo of a story of barbara');
const MEDIA_SHA = createHash('sha256').update(MEDIA).digest('hex');

/** A dump with one community and one media file, and one more community when asked for. */
function dump(dir: string, second = false) {
  const transform = join(dir, 'transform');
  const sql = join(dir, 'sql');
  mkdirSync(transform);
  mkdirSync(sql);
  writeFileSync(join(transform, 'manifest.json'), '{}');
  mkdirSync(join(transform, 'v2-media', 'communities', '10'), {
    recursive: true,
  });
  writeFileSync(join(transform, 'v2-media', MEDIA_KEY), MEDIA);
  const row = (id: number, slug: string) =>
    `INSERT INTO communities (id, name, slug, created_at, updated_at) VALUES (${id}, 'ZZSECRET', '${slug}', 1, 1);\n`;
  writeFileSync(
    join(sql, '0001-communities.sql'),
    row(10, 'barbara') +
      (second ? row(11, 'other') : '') +
      `INSERT INTO files (id, filename, original_name, path, storage_key, url, mime_type, size, checksum, community_id, created_at, updated_at)
       VALUES ('photo', 'photo.png', 'photo.png', '${MEDIA_KEY}', '${MEDIA_KEY}', '/v2/media/photo', 'image/png', ${MEDIA.length}, '${MEDIA_SHA}', 10, 1, 1);\n` +
      'CREATE TABLE _rails_migration_load (file TEXT, sha256 TEXT);\n' +
      `INSERT INTO _rails_migration_load VALUES ('0001-communities.sql', '${HASH}');\n`
  );
  writeFileSync(join(sql, 'verify.sql'), 'SELECT 1;');
  writeFileSync(
    join(sql, 'd1-import.json'),
    JSON.stringify({ files: ['0001-communities.sql'], verify: 'verify.sql' })
  );
  writeFileSync(
    join(sql, 'r2-upload-manifest.json'),
    JSON.stringify({
      objects: [
        {
          key: MEDIA_KEY,
          size: MEDIA.length,
          contentType: 'image/png',
          sha256: MEDIA_SHA,
        },
      ],
    })
  );
  writeFileSync(join(sql, '.transform-manifest.sha256'), MANIFEST_SHA);
  return ['--transform-output', transform, '--sql-out', sql];
}
const HASH = 'c'.repeat(64);
/** The SHA-256 of the transform output's manifest.json. */
const MANIFEST_SHA = createHash('sha256').update('{}').digest('hex');
/** What --apply leaves beside a transform output: the day of its first load. */
const dayFile = (files: string[]) => join(files[1]!, 'refresh-day');
/** The directory of the D1 dump among the arguments that dump() returns. */
const sqlDir = (files: string[]) => files[3];
const FLAGS = ['--refresh', DAY];
const COMMUNITY = ['--community', 'barbara'];
/** Already the 15th in UTC, still the 14th where it was written. */
const CAPTURED = ['--captured-at', '2027-01-14T23:30:00-03:00'];
const CHECK = [...FLAGS, ...COMMUNITY, ...CAPTURED];
const S3_LOAD = [...CHECK, '--apply'];
const LOAD = [...S3_LOAD, '--r2-via-wrangler'];
const WRITES = /create|export|migrations|--file|object|deploy/;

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
    expect(loaded.output).toContain(
      'one community only: 2 rows, 1 media files'
    );
    expect(loaded.output).toContain('objects=1 uploaded=1 already_present=0');
    const d1 = loaded.calls
      .split('\n')
      .filter((c) => /^wrangler d1 (?!list)/.test(c));
    expect(d1.length).toBeGreaterThan(4);
    for (const call of d1) expect(call).toContain(DB + ' ');
    for (const call of d1) expect(call).toContain('--config ' + config);
    // Every object call goes to the bucket of this copy, and the file went up once.
    const objects = loaded.calls
      .split('\n')
      .filter((call) => call.includes('r2 object '));
    expect(objects.length).toBeGreaterThan(1);
    for (const call of objects)
      expect(call).toMatch(
        new RegExp(`^wrangler r2 object (get|put) ${BUCKET}/communities/10/`)
      );
    expect(
      objects.filter((call) => call.includes('r2 object put '))
    ).toHaveLength(1);
    // The put is followed by a get of the same object: that verifies it.
    const put = objects.findIndex((call) => call.includes('r2 object put '));
    expect(
      objects[put + 1]?.startsWith(
        `wrangler r2 object get ${BUCKET}/${MEDIA_KEY} --remote --file `
      )
    ).toBe(true);
    // What the load leaves when it ended well: the hash of the manifest.
    expect(readFileSync(`${config}.verified`, 'utf8')).toBe(
      MANIFEST_SHA + '\n'
    );

    const again = run(
      'load-community.sh',
      ...files,
      ...LOAD,
      '--wipe-and-retry'
    );
    expect(again.status).toBe(1);
    expect(again.output).toContain('never loaded again');
    expect(again.calls).not.toContain('d1');

    writeFileSync(join(dir, 'size'), '499000000');
    const large = run('provision.sh', ...FLAGS, '--deploy', '--apply');
    expect(large.status).toBe(1);
    expect(large.output).toContain("guard 'd1-size' refused");
    expect(large.calls).not.toContain('wrangler deploy');
    writeFileSync(join(dir, 'size'), '1000');

    const plan = run('provision.sh', ...FLAGS, '--deploy');
    expect(plan.status, plan.output).toBe(0);
    expect(plan.calls).not.toContain('deploy');
    const switched = run('provision.sh', ...FLAGS, '--deploy', '--apply');
    expect(switched.status, switched.output).toBe(0);
    expect(switched.calls).toContain(
      `wrangler deploy --env staging --config ${config}\n`
    );
    expect(switched.calls).not.toMatch(/create|cors set/);
    // Only the real deploy leaves the record of where the Worker is.
    expect(switched.calls).toContain('--dry-run\noutput=none\n');
    expect(switched.calls).toContain(
      `--config ${config}\noutput=${join(dir, `wrangler.refresh-${DAY}.deploy.ndjson`)}\n`
    );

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
    const files = dump(dir, true);
    const { status, output, calls } = run(
      'load-community.sh',
      ...files,
      ...LOAD
    );
    expect(status).toBe(1);
    expect(output).toContain('the dump holds 2 communities');
    expect(output).not.toContain('ZZSECRET');
    expect(calls).not.toMatch(WRITES);
    expect(existsSync(config + '.verified')).toBe(false);
    // No upload was about to happen, so the day is not written either.
    expect(existsSync(dayFile(files))).toBe(false);
  }, 180_000);

  it('refuses an object over 300 MiB before any write, in a dry run too', () => {
    const { dir, run } = kit();
    expect(run('provision.sh', ...FLAGS, '--apply').status).toBe(0);
    const files = dump(dir);
    const manifest = join(sqlDir(files), 'r2-upload-manifest.json');
    const { objects } = JSON.parse(readFileSync(manifest, 'utf8'));
    // The real file is that big (sparse), and the list agrees with it.
    truncateSync(join(files[1]!, 'v2-media', MEDIA_KEY), 314572801);
    writeFileSync(
      manifest,
      JSON.stringify({
        objects: objects.map((o: { size: number }) => ({
          ...o,
          size: 314572801,
        })),
      })
    );
    // The dump is there from the start, as after an earlier run: the dry run
    // sees it too.
    for (const args of [[...CHECK, '--r2-via-wrangler'], LOAD]) {
      const { status, output, calls } = run(
        'load-community.sh',
        ...files,
        ...args
      );
      expect(status, output).toBe(1);
      expect(calls, output).not.toMatch(WRITES);
      expect(output).toContain('an object is over 300 MiB');
    }
  }, 180_000);

  it('creates nothing while the base config has a placeholder', () => {
    const { dir, run } = kit();
    // As committed, the id of the database and the address are not filled in;
    // then with only the address left.
    const committed = readFileSync(join(ROOT, 'wrangler.jsonc'), 'utf8');
    const address = base().replace(
      'example.workers.dev',
      'REPLACE-WITH-SUBDOMAIN.workers.dev'
    );
    for (const [held, text] of [
      ['as committed', committed],
      ['without its address', address],
    ] as const) {
      writeFileSync(join(dir, 'wrangler.jsonc'), text);
      for (const args of [FLAGS, [...FLAGS, '--apply']]) {
        const { status, output, calls } = run('provision.sh', ...args);
        expect(status, `${held}: ${output}`).toBe(1);
        expect(output, held).toContain(
          'unreplaced placeholder at env.staging.'
        );
        expect(calls, held).not.toMatch(/create|cors set|lifecycle add|deploy/);
      }
    }
  }, 180_000);

  it('makes nothing while env.staging has a second D1 binding', () => {
    // Wrangler takes the first binding that has the name of the command.
    const { dir, run } = kit();
    for (const other of [
      { binding: 'OLD', database_name: DB },
      { binding: DB, database_name: 'other' },
    ]) {
      const raw = parseJsonc(base()) as {
        env: { staging: { d1_databases: object[] } };
      };
      raw.env.staging.d1_databases.unshift({
        ...other,
        database_id: uuid('e'),
      });
      writeFileSync(join(dir, 'wrangler.jsonc'), JSON.stringify(raw));
      const { status, output, calls } = run(
        'provision.sh',
        ...FLAGS,
        '--apply'
      );
      expect(status, output).toBe(1);
      expect(output).toContain('must have one D1 binding only');
      expect(calls).toBe('');
    }
  }, 180_000);

  it('writes nothing to a database that is not the one of the config', () => {
    const { dir, config, run } = kit();
    expect(run('provision.sh', ...FLAGS, '--apply').status).toBe(0);
    writeFileSync(
      config,
      readFileSync(config, 'utf8').replace(NEW_ID, uuid('d'))
    );
    const { status, output, calls } = run(
      'load-community.sh',
      ...dump(dir),
      ...LOAD
    );
    expect(status).toBe(1);
    expect(output).toContain("guard 'd1-id' refused");
    expect(calls).not.toMatch(WRITES);
  }, 180_000);

  it('resumes only the dump that the database holds', () => {
    const { dir, config, run } = kit();
    expect(run('provision.sh', ...FLAGS, '--apply').status).toBe(0);
    const files = dump(dir);
    const ledger = (answer: string) =>
      writeFileSync(join(dir, 'ledger'), answer);
    const of = (sha256: string) =>
      JSON.stringify([{ results: [{ sha256 }], success: true }]);
    for (const [answer, reason] of [
      [of('d'.repeat(64)), 'another transform'],
      ['not JSON', 'cannot be read'],
    ] as const) {
      ledger(answer);
      const other = run(
        'load-community.sh',
        ...files,
        ...LOAD,
        '--wipe-and-retry'
      );
      expect(other.status).toBe(1);
      expect(other.output).toContain(reason);
      expect(other.calls).not.toMatch(/migrations|--file|object/);
    }
    // Those loads stopped before a write, and the folder stays to its day.
    expect(existsSync(`${config}.verified`)).toBe(false);
    expect(readFileSync(dayFile(files), 'utf8')).toBe(DAY + '\n');
    ledger(of(HASH));
    const same = run('load-community.sh', ...files, ...LOAD);
    expect(same.status, same.output).toBe(0);
  }, 180_000);

  it('refuses S3 credentials of another account before it writes', () => {
    const { dir, env, run } = kit();
    expect(run('provision.sh', ...FLAGS, '--apply').status).toBe(0);
    const files = dump(dir);
    Object.assign(env, {
      R2_ACCOUNT_ID: 'b'.repeat(32),
      R2_ACCESS_KEY_ID: 'test',
      R2_SECRET_ACCESS_KEY: 'test',
    });
    const other = run('load-community.sh', ...files, ...S3_LOAD);
    expect(other.status).toBe(1);
    expect(other.output).toContain('R2_ACCOUNT_ID');
    expect(other.calls).not.toMatch(WRITES);
    env.R2_ACCOUNT_ID = '';
    const none = run('load-community.sh', ...files, ...S3_LOAD);
    expect(none.status).toBe(1);
    expect(none.calls).not.toMatch(WRITES);
  }, 180_000);

  it('refuses another community, or the day of another capture', () => {
    const { dir, run } = kit();
    expect(run('provision.sh', ...FLAGS, '--apply').status).toBe(0);
    const files = dump(dir);
    const load = (community: string, ...captured: string[]) =>
      run(
        'load-community.sh',
        ...files,
        ...FLAGS,
        '--community',
        community,
        ...captured
      );
    const at = (time: string) => load('barbara', '--captured-at', time);
    const refused = {
      'another community': load('other', ...CAPTURED),
      'no capture time': load('barbara'),
      'the day before': at('2027-01-14T23:30:00Z'),
      'no time zone': at('2027-01-15T10:00:00'),
      'no such day': at('2027-02-31T10:00:00Z'),
    };
    for (const [name, { status, output, calls }] of Object.entries(refused)) {
      expect(status, name).toBe(1);
      expect(output, name).toMatch(/only for barbara|--captured-at/);
      expect(calls, name).toBe('');
    }
    expect(load('barbara', ...CAPTURED).status).toBe(0);
  }, 180_000);

  it('refuses a transform output that was used for another day, finished or not', () => {
    const { dir, run } = kit();
    expect(run('provision.sh', ...FLAGS, '--apply').status).toBe(0);
    const files = dump(dir);
    const OTHER_DAY = '20270122';
    // What load-community.sh leaves: the day, on one line.
    writeFileSync(dayFile(files), OTHER_DAY + '\n');
    // That load never ended, and then also when its copy is verified.
    for (const ended of [false, true]) {
      if (ended)
        writeFileSync(
          join(dir, `wrangler.refresh-${OTHER_DAY}.jsonc.verified`),
          MANIFEST_SHA + '\n'
        );
      for (const args of [CHECK, LOAD]) {
        const { status, output, calls } = run(
          'load-community.sh',
          ...files,
          ...args
        );
        expect(status, output).toBe(1);
        expect(output).toContain(
          `this folder was used for refresh ${OTHER_DAY}: check the --transform-output path`
        );
        expect(calls).toBe('');
      }
    }
  }, 180_000);

  it('refuses a folder with the marker of an earlier version beside it', () => {
    const { dir, run } = kit();
    expect(run('provision.sh', ...FLAGS, '--apply').status).toBe(0);
    const files = dump(dir);
    writeFileSync(`${files[1]!}.refresh-day`, DAY + '\n');
    for (const args of [CHECK, LOAD]) {
      const { status, output, calls } = run(
        'load-community.sh',
        ...files,
        ...args
      );
      expect(status, output).toBe(1);
      expect(output).toContain('transform into a new folder');
      expect(calls).toBe('');
    }
  }, 180_000);

  it('refuses a file that holds no day, and continues the same day', () => {
    const { dir, run } = kit();
    expect(run('provision.sh', ...FLAGS, '--apply').status).toBe(0);
    const files = dump(dir);
    // An empty or malformed file is refused, not ignored.
    for (const held of ['', 'latest\n', '2027-01-15\n', `${DAY}\n20270122\n`]) {
      writeFileSync(dayFile(files), held);
      for (const args of [CHECK, LOAD]) {
        const { status, output, calls } = run(
          'load-community.sh',
          ...files,
          ...args
        );
        expect(status, JSON.stringify(held)).toBe(1);
        expect(output).toContain(
          'is not one refresh day (YYYYMMDD): check the --transform-output path'
        );
        expect(calls).toBe('');
      }
    }
    // The same day continues.
    writeFileSync(dayFile(files), DAY + '\n');
    expect(run('load-community.sh', ...files, ...CHECK).status).toBe(0);
    const same = run('load-community.sh', ...files, ...LOAD);
    expect(same.status, same.output).toBe(0);
    expect(readFileSync(dayFile(files), 'utf8')).toBe(DAY + '\n');
  }, 180_000);

  it('loads the same content from a new output, and says so', () => {
    const OTHER_DAY = '20270122';
    const LINE = `-- same content as refresh ${OTHER_DAY}, which is right only when nothing changed in V1 since then`;
    // Captures and transforms are deterministic: a week without a change in V1
    // gives the same hash. Another content gives nothing to say.
    for (const [held, same] of [
      ['f'.repeat(64), false],
      [MANIFEST_SHA, true],
    ] as const) {
      const { dir, run } = kit();
      expect(run('provision.sh', ...FLAGS, '--apply').status).toBe(0);
      const files = dump(dir);
      writeFileSync(
        join(dir, `wrangler.refresh-${OTHER_DAY}.jsonc.verified`),
        held + '\n'
      );
      const dry = run('load-community.sh', ...files, ...CHECK);
      expect(dry.status, dry.output).toBe(0);
      expect(dry.output.includes(LINE)).toBe(same);
      // A dry run writes nothing.
      expect(existsSync(dayFile(files))).toBe(false);
      const real = run('load-community.sh', ...files, ...LOAD);
      expect(real.status, real.output).toBe(0);
      // One line, not more.
      expect(real.output.split(LINE)).toHaveLength(same ? 2 : 1);
      expect(readFileSync(dayFile(files), 'utf8')).toBe(DAY + '\n');
    }
  }, 180_000);

  it('refuses a missing manifest.json before any call', () => {
    const { dir, run } = kit();
    expect(run('provision.sh', ...FLAGS, '--apply').status).toBe(0);
    const files = dump(dir);
    unlinkSync(join(dir, 'transform/manifest.json'));
    for (const args of [CHECK, LOAD]) {
      const { status, output, calls } = run(
        'load-community.sh',
        ...files,
        ...args
      );
      expect(status, output).toBe(1);
      expect(output).toContain('manifest.json missing');
      expect(calls).toBe('');
    }
  }, 180_000);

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
    // The copy is not provisioned here, so another refusal would end the run
    // the same way: --skip-r2 must be what stopped it.
    const skipR2 = run('load-community.sh', ...files, ...LOAD, '--skip-r2');
    expect(skipR2.output).toContain(
      '--refresh loads rows and media together: --skip-r2 is not possible'
    );
  }, 180_000);
});

describe('another Cloudflare account in a config', () => {
  const OTHER = 'b'.repeat(32);
  const withAccount = (text: string, field: 'top' | 'staging', id: string) =>
    field === 'top'
      ? text.replace(
          '"name": "terrastories-v2-template",',
          `"name": "terrastories-v2-template",\n  "account_id": "${id}",`
        )
      : text.replace(
          '"name": "terrastories-staging-api",',
          `"name": "terrastories-staging-api",\n      "account_id": "${id}",`
        );

  it('provision refuses a config of another account before any call', () => {
    for (const field of ['top', 'staging'] as const) {
      const { dir, run } = kit();
      writeFileSync(
        join(dir, 'wrangler.jsonc'),
        withAccount(base(), field, OTHER)
      );
      const { status, output, calls } = run('provision.sh');
      expect(status, field).toBe(1);
      expect(output, field).toContain('wrangler.jsonc');
      expect(output, field).toContain('account_id');
      expect(output, field).not.toContain(OTHER);
      expect(calls, field).toBe('');
    }
  });

  it('provision accepts the same account at both levels', () => {
    const { dir, run } = kit();
    writeFileSync(
      join(dir, 'wrangler.jsonc'),
      withAccount(withAccount(base(), 'top', ACCOUNT), 'staging', ACCOUNT)
    );
    const { status, output, calls } = run('provision.sh');
    expect(status, output).toBe(0);
    expect(calls).toContain('whoami');
  });

  it('provision refuses a refresh config that already names another account', () => {
    const { config, run } = kit();
    writeFileSync(config, JSON.stringify({ account_id: OTHER }));
    const { status, output, calls } = run('provision.sh', ...FLAGS);
    expect(status).toBe(1);
    expect(output).toContain(`wrangler.refresh-${DAY}.jsonc`);
    expect(output).toContain('account_id');
    expect(output).not.toContain(OTHER);
    expect(calls).toBe('');
  });

  it('load-community refuses a refresh config of another account before it writes', () => {
    const { dir, config, run } = kit();
    expect(run('provision.sh', ...FLAGS, '--apply').status).toBe(0);
    writeFileSync(
      config,
      withAccount(readFileSync(config, 'utf8'), 'staging', OTHER)
    );
    const files = dump(dir);
    const { status, output, calls } = run(
      'load-community.sh',
      ...files,
      ...CHECK
    );
    expect(status).toBe(1);
    expect(output).toContain('account_id');
    expect(output).not.toContain(OTHER);
    expect(calls).toBe('');
  }, 180_000);
});

describe('the config named in every Wrangler call', () => {
  const OTHER = 'b'.repeat(32);
  const checked = (dir: string, config: string) => [
    join(dir, 'wrangler.jsonc'),
    config,
  ];
  const named = (calls: string, ok: string[], label: string) => {
    const wrangler = calls
      .split('\n')
      .filter((call) => call.startsWith('wrangler '));
    expect(wrangler.length, label).toBeGreaterThan(0);
    for (const call of wrangler) {
      // Wrangler loads CLOUDFLARE_ENV from .env itself: only --env wins over it.
      expect(call, label).toContain(' --env staging');
      const found = /--config (\S+)/.exec(call);
      expect(found, `${label}: ${call}`).not.toBeNull();
      expect(ok, `${label}: ${call}`).toContain(found![1]);
    }
  };

  it('names a checked config in every call, also with a stray root wrangler.json', () => {
    const { dir, config, run } = kit();
    // Wrangler prefers wrangler.json over wrangler.jsonc: a stray one must
    // never be the config a call reads.
    writeFileSync(
      join(dir, 'wrangler.json'),
      JSON.stringify({ account_id: OTHER })
    );
    const provision = run('provision.sh', ...FLAGS, '--apply');
    expect(provision.status, provision.output).toBe(0);
    named(provision.calls, checked(dir, config), 'provision');
    // Without it, wrangler offers to write the new resource into the config.
    for (const call of provision.calls.split('\n'))
      if (/ (d1|bucket) create /.test(call))
        expect(call).toContain(' --update-config=false ');
    const files = dump(dir);
    const loaded = run('load-community.sh', ...files, ...LOAD);
    expect(loaded.status, loaded.output).toBe(0);
    named(loaded.calls, checked(dir, config), 'load');
  }, 180_000);

  it('does not pass CLOUDFLARE_ENV on to wrangler', () => {
    const { dir, env, run } = kit();
    env.CLOUDFLARE_ENV = 'production';
    const { status, output } = run('provision.sh');
    expect(status, output).toBe(0);
    expect(existsSync(join(dir, 'calls.env'))).toBe(false);
  });

  it('checks an existing refresh config before it creates or changes anything', () => {
    const { config, run } = kit();
    expect(run('provision.sh', ...FLAGS, '--apply').status).toBe(0);
    writeFileSync(
      config,
      readFileSync(config, 'utf8').replace(NEW_ID, uuid('d'))
    );
    const { status, output, calls } = run('provision.sh', ...FLAGS, '--apply');
    expect(status).toBe(1);
    expect(output).toContain("guard 'd1-id' refused");
    expect(calls).not.toMatch(/create|cors set|lifecycle add/);
  }, 180_000);

  it('accepts a media file that is a symlink, as the loader follows it', () => {
    const { dir, run } = kit();
    expect(run('provision.sh', ...FLAGS, '--apply').status).toBe(0);
    const files = dump(dir);
    const source = join(files[1]!, 'v2-media', MEDIA_KEY);
    const target = join(dir, 'target');
    mkdirSync(target);
    const real = join(target, 'a-file-with-a-long-name.png');
    writeFileSync(real, MEDIA);
    unlinkSync(source);
    symlinkSync(real, source);
    const { status, output } = run('load-community.sh', ...files, ...LOAD);
    expect(status, output).toBe(0);
  }, 180_000);

  it('applies no file twice when the applied list is long', () => {
    const { dir, run } = kit();
    const files = dump(dir);
    const names = ['0001-communities.sql'];
    for (let i = 0; i < 20000; i += 1) names.push(`filler-${i}.sql`);
    writeFileSync(
      join(dir, 'applied'),
      JSON.stringify([
        { results: names.map((file) => ({ file })), success: true },
      ])
    );
    const { status, output, calls } = run(
      'load-community.sh',
      ...files,
      '--apply',
      '--skip-r2'
    );
    expect(status, output).toBe(0);
    expect(output).toContain('already_applied=1');
    expect(calls).not.toContain(
      `--file ${join(files[3]!, '0001-communities.sql')}`
    );
  }, 180_000);
});

describe('the check of the dump before the first upload', () => {
  it('refuses a media file outside the folder of the community, when the rows name it too', () => {
    const dir = mkdtempSync(join(tmpdir(), 'staging-community-'));
    const sql = sqlDir(dump(dir));
    const rows = join(sql, '0001-communities.sql');
    const list = join(sql, 'r2-upload-manifest.json');
    const good = readFileSync(rows, 'utf8');
    // The same key in the rows and in the upload list: the list is right, and
    // only the folder of the key is not that of the community.
    for (const key of ['elsewhere/photo.png', 'communities/11/photo.png']) {
      writeFileSync(rows, good.replaceAll(MEDIA_KEY, key));
      writeFileSync(
        list,
        JSON.stringify({
          objects: [
            {
              key,
              size: MEDIA.length,
              contentType: 'image/png',
              sha256: MEDIA_SHA,
            },
          ],
        })
      );
      expect(() => checkOneCommunity(sql, 'barbara'), key).toThrow(
        'refused: the media to upload are not the files of this community'
      );
    }
  });
});

describe('what step 7 of the guide leaves in the checkout', () => {
  it('keeps the output of the walkthrough and the SQL of the code out of git', () => {
    // The output of smoke.sh holds the content of barbara, a real community,
    // and super-admin.sql the hash of a code that opens the system administrator.
    // The slash says that the first path is the folder, as it is once it exists.
    const ignored = (path: string) =>
      spawnSync('git', ['check-ignore', '-q', path], { cwd: ROOT }).status;
    for (const path of [
      'walkthrough-out/',
      'walkthrough-out/staging-20270115T031200Z/results.json',
      'super-admin.sql',
    ])
      expect(ignored(path), path).toBe(0);
  });
});

describe('smoke of a refreshed copy', () => {
  const ADDRESS = SERVED_AT;
  const OTHER = '20270122';
  const SMOKE = [
    '--apply',
    '--skip-destructive',
    '--skip-r2-probe',
    '--refresh',
    DAY,
  ];
  /** A kit where smoke needs no network: curl answers, date says one day. */
  const smokeKit = () => {
    const k = kit();
    const bin = join(k.dir, 'bin');
    writeFileSync(
      join(bin, 'curl'),
      `#!/usr/bin/env bash
for a in "$@"; do url="$a"; done
echo "curl $url" >> "${k.dir}/calls"
case "$url" in */health) printf 200 ;; *) printf 404 ;; esac
`
    );
    writeFileSync(
      join(bin, 'date'),
      `#!/usr/bin/env bash
case "$*" in *+%F) echo 2026-01-01 ;; *) echo 20260101T000000Z ;; esac
`
    );
    for (const name of ['curl', 'date']) chmodSync(join(bin, name), 0o755);
    const marks = join(k.dir, 'marks');
    mkdirSync(marks);
    Object.assign(k.env, {
      STAGING_URL: ADDRESS,
      STAGING_MARKER_DIR: marks,
      WT_SUPER_IDENTIFIER: 'operator',
      WT_SUPER_PASSWORD: 'test',
    });
    const stamp = join(k.dir, `wrangler.refresh-${DAY}.jsonc.verified`);
    // Both copies were deployed once; `serve` says which one is served now.
    writeCopy(k.dir, DAY);
    writeCopy(k.dir, OTHER);
    const serve = (day: string) => {
      writeFileSync(join(k.dir, 'status'), statusAnswer());
      writeFileSync(join(k.dir, 'view'), viewAnswer(day));
    };
    serve(DAY);
    return { ...k, marks, stamp, serve };
  };
  const marker = (marks: string, ...parts: string[]) =>
    join(
      marks,
      `.staging-import-utc-day-${createHash('sha256').update(ADDRESS).digest('hex').slice(0, 12)}${parts.map((p) => '-' + p).join('')}`
    );

  it('walks another copy at the same address on the same day, each one once', () => {
    const { dir, stamp, marks, run, serve } = smokeKit();
    writeFileSync(stamp, 'x\n');
    writeFileSync(join(dir, `wrangler.refresh-${OTHER}.jsonc.verified`), 'x\n');
    // The first copy was walked today, under the same address.
    const firstCopy = marker(marks);
    writeFileSync(firstCopy, '2026-01-01\n');
    const smoke = (day: string) => run('smoke.sh', ...SMOKE.slice(0, -1), day);

    // Its marker does not stop the copy of a refresh.
    const walked = smoke(DAY);
    expect(walked.status, walked.output).toBe(0);
    expect(walked.calls).toContain('run walkthrough');
    expect(walked.output).toContain(`refresh ${DAY}`);
    expect(readFileSync(marker(marks, DAY), 'utf8')).toBe('2026-01-01\n');
    // The same copy is not walked twice that day.
    const again = smoke(DAY);
    expect(again.status, again.output).toBe(0);
    expect(again.output).toContain('walkthrough already ran today');
    expect(again.calls).not.toContain('walkthrough');
    // That stops no other copy, once the Worker serves it.
    serve(OTHER);
    const third = smoke(OTHER);
    expect(third.status, third.output).toBe(0);
    expect(third.calls).toContain('run walkthrough');
    expect(readFileSync(marker(marks, OTHER), 'utf8')).toBe('2026-01-01\n');

    // Each has a marker of its own; the one without a refresh is as before.
    expect(
      readdirSync(marks)
        .filter((name) => name.startsWith('.staging-'))
        .sort()
    ).toEqual(
      [marker(marks), marker(marks, DAY), marker(marks, OTHER)]
        .map((path) => basename(path))
        .sort()
    );
    expect(readFileSync(firstCopy, 'utf8')).toBe('2026-01-01\n');

    // A dry run says which copy it takes, and walks nothing.
    const plan = run(
      'smoke.sh',
      '--skip-destructive',
      '--skip-r2-probe',
      '--refresh',
      DAY
    );
    expect(plan.status, plan.output).toBe(0);
    expect(plan.output).toContain(`refresh ${DAY}`);
    expect(plan.calls).not.toContain('walkthrough');
  }, 120_000);

  it('walks nothing and trusts no marker while the Worker serves another copy', () => {
    const { stamp, marks, run, serve } = smokeKit();
    writeFileSync(stamp, 'x\n');
    // After a rollback: the other copy is served.
    serve(OTHER);
    for (const marked of [false, true]) {
      if (marked) writeFileSync(marker(marks, DAY), '2026-01-01\n');
      const { status, output, calls } = run('smoke.sh', ...SMOKE);
      expect(status, output).toBe(1);
      expect(output).toContain(
        `the Worker does not serve the copy of refresh ${DAY}`
      );
      expect(output).not.toContain('already ran today');
      expect(calls).not.toContain('walkthrough');
      expect(existsSync(marker(marks, DAY))).toBe(marked);
    }
  }, 120_000);

  it('checks the account of the refresh config before its first request', () => {
    const { dir, stamp, run } = smokeKit();
    writeFileSync(stamp, 'x\n');
    const config = join(dir, `wrangler.refresh-${DAY}.jsonc`);
    const parsed = JSON.parse(readFileSync(config, 'utf8')) as {
      env: { staging: { account_id?: string } };
    };
    parsed.env.staging.account_id = 'b'.repeat(32);
    writeFileSync(config, JSON.stringify(parsed));
    const { status, output, calls } = run('smoke.sh', ...SMOKE);
    expect(status).toBe(1);
    expect(output).toContain('account_id');
    expect(calls).not.toContain('curl');
    expect(calls).not.toContain('whoami');
  }, 120_000);

  it('refuses what does not fit a refreshed copy, before any call', () => {
    const { stamp, run } = smokeKit();
    // What is asked for, with the arguments, the reason, and whether the copy
    // of the refresh was loaded and verified on this machine.
    for (const [what, args, reason, verified] of [
      ['--local', [...SMOKE, '--local'], /--refresh is not for --local/, true],
      [
        'another community',
        [...SMOKE, '--community', 'sierra_alta'],
        /--refresh is for barbara only/,
        true,
      ],
      [
        'the erasure',
        ['--apply', '--skip-r2-probe', '--refresh', DAY],
        /--skip-destructive/,
        true,
      ],
      [
        'the probe',
        ['--apply', '--skip-destructive', '--refresh', DAY],
        /--skip-r2-probe/,
        true,
      ],
      ['a copy not verified', SMOKE, /not loaded and verified/, false],
    ] as const) {
      if (verified) writeFileSync(stamp, 'x\n');
      else unlinkSync(stamp);
      const { status, output, calls } = run('smoke.sh', ...args);
      expect(status, what).toBe(1);
      expect(output, what).toMatch(reason);
      expect(calls, what).toBe('');
    }
  }, 120_000);
});
