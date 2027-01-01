/**
 * Weekly refresh of the shadow (#429, scripts/shadow/REFRESH.md): two captures
 * of a changing synthetic V1, served by the real Node entrypoint through
 * ROOT/current. Copy B must hold nothing of copy A.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  rmdir,
  stat,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hash } from 'bcrypt';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  checkSpace,
  copyName,
  loadCopy,
  run,
} from '../../scripts/shadow/refresh.js';
import { captureRailsToBundle } from '../../src/migration/rails/capture.js';
import {
  ARGON2ID_ALGORITHM,
  ARGON2ID_PARAMS,
} from '../../src/shared/auth-policy.js';
import { makeDerivedKey, makeVerifierSalt } from '../hono/auth-test-utils.js';
import {
  fixtureDir,
  loadFixtureSql,
  withIsolatedRailsDatabase,
} from './pg-test-helper.js';

const sourceUrl = process.env.RAILS_MIGRATION_TEST_DATABASE_URL;
const describeWithPostgres = sourceUrl ? describe : describe.skip;

const TIME_A = '2026-12-01T03:02:11Z';
const TIME_B = '2026-12-08T03:02:11Z';
const A = '20261201T030211Z';
const B = '20261208T030211Z';
const NEW_PHOTO = Buffer.from('synthetic replacement photo');
// Has a script, so the converter refuses it.
const BAD_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><script>1</script></svg>'
);

/** What happens in V1 between the two captures, as Rails leaves the rows. */
const WEEK_OF_CHANGES = `
  -- delete story 30 and its media file
  DELETE FROM places_stories WHERE story_id = 30;
  DELETE FROM speaker_stories WHERE story_id = 30;
  DELETE FROM media_links WHERE story_id = 30;
  DELETE FROM curriculum_stories WHERE story_id = 30;
  DELETE FROM active_storage_attachments WHERE id IN (101, 116);
  DELETE FROM media WHERE id = 70;
  DELETE FROM stories WHERE id = 30;
  -- replace the photo of place 50 (its old variant goes too)
  DELETE FROM active_storage_attachments WHERE id IN (102, 114);
  DELETE FROM active_storage_variant_records WHERE id = 120;
  DELETE FROM active_storage_blobs WHERE id IN (100, 101, 113, 115);
  INSERT INTO active_storage_blobs(id, key, filename, content_type, metadata, byte_size, checksum, created_at, service_name)
    VALUES (116, 'placephoto02', 'new-photo.png', 'image/png', '{"identified":true}', ${NEW_PHOTO.length},
      '${createHash('md5').update(NEW_PHOTO).digest('base64')}', '2026-12-05', 'local');
  INSERT INTO active_storage_attachments(id, name, record_type, record_id, blob_id, created_at)
    VALUES (117, 'photo', 'Place', 50, 116, '2026-12-05');
  -- edit, restrict, unpublish, add
  UPDATE stories SET title = 'Edited title', updated_at = '2026-12-05' WHERE id = 35;
  UPDATE stories SET permission_level = 1, updated_at = '2026-12-05' WHERE id = 36;
  UPDATE communities SET public = false, updated_at = '2026-12-05' WHERE id = 13;
  INSERT INTO stories(id, title, "desc", created_at, updated_at, permission_level, community_id)
    VALUES (37, 'Added story', '<p>Added</p>', '2026-12-05', '2026-12-05', 0, 10);
  INSERT INTO places_stories(id, story_id, place_id) VALUES (20, 37, 50);
`;

/** Two users without a community, and an SVG photo that cannot be converted. */
const FOR_OPTIONS = `
  INSERT INTO users(id, email, encrypted_password, sign_in_count, created_at, updated_at, role, community_id, super_admin, username, name)
    SELECT id, 'orphan' || id || '@example.org', (SELECT encrypted_password FROM users WHERE username = 'member_rio'),
      0, '2021-01-01', '2021-01-01', 1, NULL, false, 'orphan' || id, 'Orphan'
    FROM unnest(ARRAY[300, 301]) AS id;
  INSERT INTO active_storage_blobs(id, key, filename, content_type, metadata, byte_size, checksum, created_at, service_name)
    VALUES (130, 'badsvgphoto1', 'bad.svg', 'image/svg+xml', '{"identified":true}', ${BAD_SVG.length},
      '${createHash('md5').update(BAD_SVG).digest('base64')}', '2026-12-05', 'local');
  INSERT INTO active_storage_attachments(id, name, record_type, record_id, blob_id, created_at)
    VALUES (130, 'photo', 'Place', 54, 130, '2026-12-05');
`;

const RIO = '/explore/communities/rio_verde';
const LAGO = '/explore/communities/lago_azul';
const media = (id: string) => `/v2/public/communities/rio_verde/media/${id}`;

/** Damage a loaded copy, and make sure that the damage was done. */
async function alter(copy: string, sql: string): Promise<void> {
  const db = new Database(join(copy, 'v2.sqlite'));
  try {
    expect(db.prepare(sql).run().changes).toBe(1);
  } finally {
    db.close();
  }
}

describe('the capture time', () => {
  it('becomes the name of the copy, in UTC', () => {
    expect(copyName(TIME_A)).toBe(A);
    expect(copyName('2026-12-01T00:02:11-03:00')).toBe(A);
  });

  it.each([
    '',
    '2026-12-01',
    '2026-12-01T03:02:11',
    '2999-01-01T00:00:00Z',
    '2026-02-31T00:00:00Z',
  ])('refuses %j', (time) =>
    expect(() => copyName(time)).toThrow(/--captured-at/)
  );
});

describeWithPostgres('shadow refresh', () => {
  let work: string;
  let root: string;
  let server: ChildProcess | undefined;
  let base = '';
  let cookie = '';

  const bundle = (copy: string) => join(work, `bundle-${copy}`);
  const current = () => readlink(join(root, 'current'));
  const load = (
    copy: string,
    beforeStage?: Parameters<typeof loadCopy>[0]['beforeStage']
  ) =>
    loadCopy({
      root,
      copy,
      bundleDir: bundle(copy),
      allowManual: true,
      beforeStage,
    });
  const unverified = async () =>
    (await readdir(join(root, 'copies'))).filter((n) => n.includes('.'));
  const sha256 = async (name: string) =>
    createHash('sha256')
      .update(await readFile(name))
      .digest('hex');

  const query = <T>(copy: string, sql: string) => {
    const db = new Database(join(root, 'copies', copy, 'v2.sqlite'), {
      readonly: true,
    });
    try {
      return db.prepare(sql).pluck().all() as T[];
    } finally {
      db.close();
    }
  };
  const fileIds = (copy: string) => query<string>(copy, 'SELECT id FROM files');
  const fileOf = (copy: string, attachment: number) =>
    query<string>(
      copy,
      `SELECT file_id FROM attachments WHERE id = ${attachment}`
    )[0]!;

  const get = (path: string, session = '') =>
    fetch(base + path, { headers: { cookie: session } });
  const status = async (path: string, session = '') => {
    const response = await get(path, session);
    await response.arrayBuffer();
    return response.status;
  };

  /** Does a process have the database of this copy open? As `fuser` sees it. */
  const isOpen = async (copy: string) => {
    const file = await realpath(join(root, 'copies', copy, 'v2.sqlite'));
    for (const pid of (await readdir('/proc')).filter((n) => /^\d+$/.test(n))) {
      const fds = await readdir(`/proc/${pid}/fd`).catch(() => []);
      for (const fd of fds)
        if ((await readlink(`/proc/${pid}/fd/${fd}`).catch(() => '')) === file)
          return true;
    }
    return false;
  };

  const stop = async () => {
    if (!server) return;
    const ended = once(server, 'exit');
    server.kill('SIGTERM');
    await ended;
    server = undefined;
  };

  /** Stop V2 and start it again, always with the same settings. */
  const restart = async () => {
    await stop();
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address() as AddressInfo;
    await new Promise((resolve) => probe.close(resolve));
    base = `http://127.0.0.1:${port}`;
    // As the guide says: one look at the link for both settings.
    const copy = await realpath(join(root, 'current'));
    server = spawn(
      process.execPath,
      ['node_modules/tsx/dist/cli.mjs', 'src/hono-server.ts'],
      {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          NODE_ENV: 'development',
          HONO_PORT: String(port),
          HONO_PUBLIC_ORIGIN: base,
          AUTH_SERVER_SECRET: 'e'.repeat(48),
          DATABASE_URL: join(copy, 'v2.sqlite'),
          HONO_STORAGE_ROOT: join(copy, 'media'),
        },
        stdio: 'ignore',
      }
    );
    await vi.waitFor(async () => expect(await status('/ready')).toBe(200), {
      timeout: 90_000,
      interval: 250,
    });
  };

  const signIn = async () => {
    const post = async (path: string, body: unknown) => {
      const response = await fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify(body),
      });
      expect(response.status, path).toBe(200);
      return response;
    };
    const identifier = 'member_rio';
    const { salt, params } = (await (
      await post('/v2/auth/prelogin', { identifier })
    ).json()) as { salt: string; params: { cost: number } };
    const login = await post('/v2/auth/login', {
      identifier,
      derivedKey: await hash(
        'fixture-pass-member-2026',
        `$2b$${String(params.cost).padStart(2, '0')}$${salt}`
      ),
      upgrade: {
        algorithm: ARGON2ID_ALGORITHM,
        salt: makeVerifierSalt(),
        params: { ...ARGON2ID_PARAMS },
        derivedKey: makeDerivedKey(),
      },
    });
    return login.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
  };

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), 'shadow-refresh-'));
    root = join(work, 'shadow');
    const blobRoot = join(work, 'blobs');
    await cp(join(fixtureDir, 'blobs'), blobRoot, { recursive: true });
    await withIsolatedRailsDatabase(sourceUrl!, async (dbUrl, pool) => {
      const capture = (copy: string) =>
        captureRailsToBundle({
          sourceUrl: dbUrl,
          outputDir: bundle(copy),
          blobRoot,
        });
      await loadFixtureSql(pool, '2024');
      await pool.query(
        await readFile(join(fixtureDir, 'golden-data.sql'), 'utf8')
      );
      await capture(A);
      await pool.query(WEEK_OF_CHANGES);
      await writeFile(join(blobRoot, 'placephoto02'), NEW_PHOTO);
      await capture(B);
      await pool.query(FOR_OPTIONS);
      await writeFile(join(blobRoot, 'badsvgphoto1'), BAD_SVG);
      await capture('options');
    });
    await load(A);
    await restart();
    cookie = await signIn();
  }, 240_000);

  afterAll(async () => {
    await stop();
    if (work) await rm(work, { recursive: true, force: true });
  });

  it('serves copy A', async () => {
    expect(await current()).toBe(`copies/${A}`);
    for (const path of [
      `${RIO}/stories/30`,
      `${RIO}/stories/36`,
      LAGO,
      media(fileOf(A, 101)),
      media(fileOf(A, 102)),
    ]) {
      const response = await get(path);
      expect(response.status, path).toBe(200);
      // No browser or proxy may keep an answer for after the refresh.
      expect(response.headers.get('cache-control'), path).toBe('no-store');
      await response.arrayBuffer();
    }
    expect(await status(`/v2/media/${fileOf(A, 101)}`, cookie)).toBe(200);
  });

  it.each<[string, 'load' | 'verify', (copy: string) => Promise<void>, RegExp]>(
    [
      [
        'a media file changes before the load',
        'load',
        async (copy) => {
          const files = join(copy, 'transform', 'v2-media');
          const entries = await readdir(files, {
            recursive: true,
            withFileTypes: true,
          });
          const first = entries.find((entry) => entry.isFile())!;
          await writeFile(join(first.parentPath, first.name), 'altered');
        },
        /wrong size|SHA-256/,
      ],
      [
        'a loaded media file is missing',
        'verify',
        async (copy) => {
          await rm(join(copy, 'media'), { recursive: true });
          await mkdir(join(copy, 'media'));
        },
        /media directory/,
      ],
      [
        'the media directory holds another file',
        'verify',
        (copy) => writeFile(join(copy, 'media', 'left-over'), ''),
        /media directory/,
      ],
      [
        'a loaded row is missing',
        'verify',
        (copy) => alter(copy, 'DELETE FROM story_places WHERE story_id = 37'),
        /rows of the manifest/,
      ],
      [
        'a loaded row is altered',
        'verify',
        (copy) => alter(copy, "UPDATE stories SET title = 'x' WHERE id = 37"),
        /differs from the converted capture/,
      ],
    ]
  )(
    'keeps serving A when %s',
    async (_name, stage, damage, reason) => {
      const before = await sha256(join(root, 'current', 'v2.sqlite'));
      const known = await unverified();
      const failure = await load(B, async (next, copy) => {
        if (next === stage) await damage(copy);
      }).catch((error: Error) => error);
      expect(failure).toMatchObject({ message: `stopped at ${stage}` });
      expect(await current()).toBe(`copies/${A}`);
      expect(await sha256(join(root, 'current', 'v2.sqlite'))).toBe(before);
      expect(await status(`${RIO}/stories/30`)).toBe(200);
      const [left] = (await unverified()).filter((n) => !known.includes(n));
      expect(
        await readFile(join(root, 'copies', left!, 'error.txt'), 'utf8')
      ).toMatch(reason);
      // It can never be served.
      const lines: string[] = [];
      expect(
        await run(['use', '--root', root, '--copy', left!], (l) =>
          lines.push(l)
        )
      ).toBe(1);
      expect(lines.join()).toMatch(/not a verified copy/);
    },
    120_000
  );

  it('keeps serving A when a file cannot be written, and prints no names', async () => {
    // A 64 KiB limit on each file stands in for a disk that fills up.
    const result = spawnSync(
      'bash',
      [
        '-c',
        'trap "" XFSZ; ulimit -f 64; exec "$@"',
        'bash',
        ...[process.execPath, 'node_modules/tsx/dist/cli.mjs'],
        ...['scripts/shadow/refresh.ts', 'load', '--allow-manual'],
        ...['--root', root, '--bundle', bundle(B), '--captured-at', TIME_B],
      ],
      { encoding: 'utf8', env: { ...process.env, TSX_DISABLE_CACHE: '1' } }
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/^refresh: stopped at transform/);
    expect(result.stdout + result.stderr).not.toMatch(
      /rio_verde|lago|communities\/|shadow-refresh-/i
    );
    expect(await current()).toBe(`copies/${A}`);
    expect(await status(`${RIO}/stories/30`)).toBe(200);
  }, 120_000);

  it('stops on MANUAL rows with their number only', async () => {
    const lines: string[] = [];
    const code = await run(
      [
        ...['load', '--root', root, '--bundle', bundle(B)],
        ...['--captured-at', TIME_B],
      ],
      (line) => lines.push(line)
    );
    expect(code).toBe(1);
    expect(lines[0]).toMatch(/^refresh: stopped at transform: \d+ MANUAL rows/);
    expect(lines.join('\n')).not.toContain('#');
  });

  it('refuses a disk that is too small, before it writes', async () => {
    const known = await unverified();
    await expect(checkSpace(bundle(B), root, 1024)).rejects.toThrow(
      /^not enough disk space: \d+ MiB needed, 1 MiB free$/
    );
    await expect(checkSpace(bundle(B), root)).resolves.toBeUndefined();
    expect(await unverified()).toEqual(known);
  });

  it('refuses a copy that exists already', async () => {
    await expect(load(A)).rejects.toThrow(/exists already/);
  });

  it('serves copy B only, after the switch and a restart', async () => {
    const lines: string[] = [];
    const code = await run(
      [
        ...['load', '--root', root, '--bundle', bundle(B), '--allow-manual'],
        ...['--captured-at', TIME_B],
      ],
      (line) => lines.push(line)
    );
    expect(code, lines.join('\n')).toBe(0);
    expect(lines).toContain(`copy ${A}: not current`);
    expect(lines).toContain(`copy ${B}: current`);
    expect(lines.join('\n')).not.toMatch(/rio_verde|lago|communities\//i);
    expect(await current()).toBe(`copies/${B}`);
    // The database that V2 will open is exactly the converted capture B.
    expect(await sha256(join(root, 'current', 'v2.sqlite'))).toBe(
      await sha256(join(root, 'current', 'transform', 'v2.sqlite'))
    );
    // The running V2 keeps the whole of A, rows and files, until its restart.
    expect(await status(`${RIO}/stories/30`)).toBe(200);
    expect(await status(media(fileOf(A, 101)))).toBe(200);
    // The guide proves with this that no V2 is left on an old copy.
    expect(await isOpen(A)).toBe(true);

    await restart();
    expect(await isOpen(A)).toBe(false);
    expect(await isOpen(B)).toBe(true);

    // Added, edited and replaced.
    const answers: string[] = [];
    for (const path of [
      '/explore/communities',
      RIO,
      `${RIO}/stories`,
      `${RIO}/stories/35`,
      `${RIO}/stories/37`,
      `${RIO}/places/50`,
    ]) {
      const response = await get(path);
      expect(response.status, path).toBe(200);
      answers.push(await response.text());
    }
    const all = answers.join('\n');
    expect(all).toContain('Added story');
    expect(all).toContain('Edited title');
    const photo = await get(media(fileOf(B, 117)));
    expect(Buffer.from(await photo.arrayBuffer())).toEqual(NEW_PHOTO);

    // Deleted, restricted and unpublished.
    for (const path of [`${RIO}/stories/30`, `${RIO}/stories/36`, LAGO])
      expect(await status(path), path).toBe(404);
    for (const old of ['Public Story', 'Zulu Story', 'Alpha Story', 'Lago'])
      expect(all).not.toContain(old);

    // A session of A is not one of B.
    expect(await status(`/v2/media/${fileOf(B, 117)}`, cookie)).toBe(401);
    const member = await signIn();
    expect(await status(`/v2/media/${fileOf(B, 117)}`, member)).toBe(200);

    // Every file that only A holds is gone, for visitors and for members.
    const kept = fileIds(B);
    const gone = fileIds(A).filter((id) => !kept.includes(id));
    expect(gone).toEqual(
      expect.arrayContaining([fileOf(A, 101), fileOf(A, 102)])
    );
    for (const id of gone) {
      expect(await status(media(id)), 'public').toBe(404);
      expect(await status(`/v2/media/${id}`, member), 'member').toBe(404);
      expect(all).not.toContain(id);
    }
  }, 240_000);

  const use = (copy: string, print: (line: string) => void = () => undefined) =>
    run(['use', '--root', root, '--copy', copy], print);

  it('goes back to copy A', async () => {
    expect(await use('20200101T000000Z')).toBe(1);
    expect(await current()).toBe(`copies/${B}`);
    expect(await use(A)).toBe(0);
    expect(await current()).toBe(`copies/${A}`);
    await restart();
    expect(await status(`${RIO}/stories/30`)).toBe(200);
    expect(await status(`${RIO}/stories/37`)).toBe(404);
    // Nothing was deleted on the way.
    expect(await readdir(join(root, 'copies'))).toEqual(
      expect.arrayContaining([A, B])
    );
  }, 120_000);

  const firstFile = (copy: string) =>
    join(
      copy,
      'media',
      query<string>(B, 'SELECT storage_key FROM files LIMIT 1')[0]!
    );

  it.each<[string, (copy: string) => unknown, RegExp]>([
    [
      'the database is damaged',
      async (copy) => {
        const name = join(copy, 'v2.sqlite');
        const db = new Database(name);
        const [root, size] = [
          db
            .prepare(
              "SELECT rootpage FROM sqlite_master WHERE name = 'files_mime_type_idx'"
            )
            .pluck()
            .get() as number,
          db.pragma('page_size', { simple: true }) as number,
        ];
        db.close();
        const bytes = await readFile(name);
        bytes.fill(0xff, (root - 1) * size, root * size);
        await writeFile(name, bytes);
      },
      /database of this copy is damaged/,
    ],
    [
      'the database is of a newer release',
      (copy) =>
        alter(
          copy,
          "INSERT INTO __drizzle_migrations(hash, created_at) VALUES ('newer', 9999999999999)"
        ),
      /of another release/,
    ],
    [
      'the media directory is missing',
      (copy) => rm(join(copy, 'media'), { recursive: true }),
      /no media directory/,
    ],
    [
      'a media file is missing',
      (copy) => rm(firstFile(copy)),
      /^refresh: 1 media files .* missing/,
    ],
    [
      'a media file is short',
      (copy) => truncate(firstFile(copy), 3),
      /^refresh: 1 media files .* wrong size/,
    ],
    [
      'a media file has other contents of the same size',
      async (copy) => {
        const bytes = await readFile(firstFile(copy));
        bytes[0]! ^= 0xff;
        await writeFile(firstFile(copy), bytes);
      },
      /^refresh: 1 media files .* other contents/,
    ],
    [
      'load did not publish it',
      (copy) => rm(join(copy, 'verified')),
      /not a verified copy/,
    ],
    [
      'it is another copy under a new name',
      (copy) => writeFile(join(copy, 'verified'), `${B}\n`),
      /not a verified copy/,
    ],
  ])('use refuses a copy when %s', async (_name, damage, reason) => {
    const damaged = '20261209T000000Z';
    const directory = join(root, 'copies', damaged);
    await cp(join(root, 'copies', B), directory, { recursive: true });
    try {
      // Only the damage below may be the reason.
      await writeFile(join(directory, 'verified'), `${damaged}\n`);
      await damage(directory);
      const lines: string[] = [];
      expect(await use(damaged, (line) => lines.push(line))).toBe(1);
      expect(lines.join('\n')).toMatch(reason);
      expect(await current()).toBe(`copies/${A}`);
    } finally {
      await rm(directory, { recursive: true });
    }
  });

  it('survives a stop between the final name and the switch', async () => {
    const copy = '20261210T000000Z';
    const options = { root, copy, bundleDir: bundle(B), allowManual: true };
    await expect(
      loadCopy({
        ...options,
        beforeStage: async (stage) => {
          if (stage === 'switch') throw new Error('stopped');
        },
      })
    ).rejects.toThrow('stopped at switch');
    expect(await current()).toBe(`copies/${A}`);
    expect(await use(copy)).toBe(0);
    expect(await current()).toBe(`copies/${copy}`);
    expect(await use(A)).toBe(0);
  }, 120_000);

  it.each<[string, (root: string) => Promise<unknown>, string]>([
    [
      'the directory cannot be synced',
      // Writable but not readable, so fsync cannot open it.
      async (other) => {
        await mkdir(other);
        await mkdir(join(other, 'copies'), { mode: 0o300 });
      },
      'copies',
    ],
    [
      'the link cannot change',
      (other) => mkdir(join(other, 'current'), { recursive: true }),
      'current',
    ],
  ])(
    'keeps the reason with the named copy when %s',
    async (_name, obstruct, obstacle) => {
      const other = join(work, `blocked-${obstacle}`);
      await obstruct(other);
      const lines: string[] = [];
      const code = await run(
        [
          ...['load', '--root', other, '--bundle', bundle(B)],
          ...['--captured-at', TIME_B, '--allow-manual'],
        ],
        (line) => lines.push(line)
      );
      // Take the obstacle away first, so that a failure leaves nothing locked.
      if (obstacle === 'copies') await chmod(join(other, 'copies'), 0o700);
      else await rmdir(join(other, 'current'));
      expect(code).toBe(1);
      expect(lines[0]).toMatch(/^refresh: stopped at switch \([A-Z]+\)$/);
      expect(lines[1]).toContain('error.txt of the new copy');
      expect(
        await readFile(join(other, 'copies', B, 'error.txt'), 'utf8')
      ).toMatch(/^switch: E/);
      // That copy is usable, error.txt and all.
      const used = ['use', '--root', other, '--copy', B];
      expect(await run(used, () => undefined)).toBe(0);
    },
    120_000
  );

  it('says that the switch happened when only the sync after it fails', async () => {
    const other = join(work, 'unsynced');
    // Writable but not readable, so fsync cannot open it.
    await mkdir(other, { mode: 0o300 });
    const lines: string[] = [];
    const print = (line: string) => lines.push(line);
    const code = await run(
      [
        ...['load', '--root', other, '--bundle', bundle(B)],
        ...['--captured-at', TIME_B, '--allow-manual'],
      ],
      print
    );
    const loaded = lines.splice(0);
    const back = await run(['use', '--root', other, '--copy', B], print);
    await chmod(other, 0o700);
    for (const [status, output] of [
      [code, loaded],
      [back, lines],
    ] as const) {
      expect(status, output.join('\n')).toBe(0);
      expect(output.join('\n')).toMatch(
        /^switched: current is now 20261208T030211Z\..*\nwarning: the switch happened, .* \(EACCES\)/m
      );
      expect(output).toContain(`copy ${B}: current`);
    }
    expect(await readlink(join(other, 'current'))).toBe(`copies/${B}`);
  }, 120_000);

  it('says that the switch happened when the copies cannot be listed', async () => {
    const copies = join(root, 'copies');
    const lines: string[] = [];
    await chmod(copies, 0o300);
    const code = await use(A, (line) => lines.push(line));
    await chmod(copies, 0o700);
    expect(code).toBe(0);
    expect(lines[0]).toMatch(/^switched: /);
    expect(lines[1]).toMatch(/cannot be listed \(EACCES\)/);
  });

  it('prints the error code when it fails outside the stages', async () => {
    const other = join(work, 'read-only');
    await mkdir(other, { mode: 0o500 });
    for (const [args, code] of [
      [['status', '--root', join(work, 'missing')], 'ENOENT'],
      [
        [
          ...['load', '--root', other, '--bundle', bundle(B)],
          ...['--captured-at', TIME_B],
        ],
        'EACCES',
      ],
    ] as const) {
      const lines: string[] = [];
      expect(await run([...args], (line) => lines.push(line))).toBe(1);
      expect(lines).toEqual([`refresh: did not finish (${code})`]);
    }
  });

  it('keeps every file private under umask 022', async () => {
    const other = join(work, 'umask');
    const child = spawn(
      'bash',
      [
        '-c',
        'umask 022; exec "$@"',
        'bash',
        ...[process.execPath, 'node_modules/tsx/dist/cli.mjs'],
        ...['scripts/shadow/refresh.ts', 'load', '--allow-manual'],
        ...['--root', other, '--bundle', bundle(B), '--captured-at', TIME_B],
      ],
      { stdio: 'ignore' }
    );
    const ended = once(child, 'exit');
    // Look all the time: a killed run leaves what is there at that moment.
    const open = new Set<string>();
    const look = async () => {
      const entries = await readdir(other, {
        recursive: true,
        withFileTypes: true,
      }).catch(() => []);
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const found = await stat(join(entry.parentPath, entry.name)).catch(
          () => undefined
        );
        if (found && (found.mode & 0o077) !== 0)
          open.add(`${entry.name} ${(found.mode & 0o777).toString(8)}`);
      }
    };
    while (child.exitCode === null && child.signalCode === null) {
      await look();
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await ended;
    await look();
    expect(child.exitCode).toBe(0);
    expect([...open]).toEqual([]);
  }, 120_000);

  describe('the options of load', () => {
    const loadWith = async (name: string, ...options: string[]) => {
      const lines: string[] = [];
      const code = await run(
        [
          ...['load', '--root', join(work, name), '--allow-manual'],
          ...['--bundle', bundle('options'), '--captured-at', TIME_B],
          ...options,
        ],
        (line) => lines.push(line)
      );
      return { code, output: lines.join('\n') };
    };
    const list = async (name: string, entries: string) => {
      const path = join(work, name);
      await writeFile(path, `user_id,community_id\n${entries}\n`);
      return path;
    };
    const select = (name: string, sql: string) =>
      query<string>(join('..', '..', name, 'copies', B), sql);
    const USERS = 'SELECT username FROM users ORDER BY id';
    const COMMUNITIES = 'SELECT slug FROM communities ORDER BY id';

    it('takes everything but system users and users without a community by default', async () => {
      const { code, output } = await loadWith('plain');
      expect(code, output).toBe(0);
      expect(select('plain', COMMUNITIES)).toEqual(
        expect.arrayContaining(['rio_verde', 'lago_azul'])
      );
      const users = select('plain', USERS);
      expect(users).toContain('member_rio');
      expect(users).not.toContain('orphan300');
      expect(
        select('plain', "SELECT id FROM users WHERE role = 'super_admin'")
      ).toEqual([]);
    }, 120_000);

    it('applies --community, --include-system-users and --assign-users', async () => {
      const { code, output } = await loadWith(
        'chosen',
        ...['--community', 'rio_verde', '--include-system-users'],
        ...['--assign-users', await list('list.csv', '300,10')]
      );
      expect(code, output).toBe(0);
      expect(select('chosen', COMMUNITIES)).toEqual(['rio_verde']);
      expect(
        select(
          'chosen',
          "SELECT count(*) FROM users WHERE role = 'super_admin'"
        )
      ).not.toEqual([0]);
      expect(
        select(
          'chosen',
          "SELECT community_id FROM users WHERE username = 'orphan300'"
        )
      ).toEqual([10]);
      expect(select('chosen', USERS)).not.toContain('orphan301');
    }, 120_000);

    it('applies --require-media-conversion', async () => {
      const { code, output } = await loadWith(
        'converted',
        '--require-media-conversion'
      );
      expect(code).toBe(1);
      expect(output).toMatch(/^refresh: stopped at transform$/m);
      expect(output).not.toContain('130');
      const copies = join(work, 'converted', 'copies');
      const [left] = await readdir(copies);
      expect(await readFile(join(copies, left!, 'error.txt'), 'utf8')).toMatch(
        /active_storage_blobs#130 svg_script/
      );
    }, 120_000);

    it('refuses a wrong or a second assignment list, and prints no ids', async () => {
      const wrong = await list('wrong.csv', '987654,10');
      const failed = await loadWith('wrong', '--assign-users', wrong);
      expect(failed.code).toBe(1);
      expect(failed.output).toMatch(/^refresh: stopped at transform$/m);
      expect(failed.output).not.toMatch(/987654|wrong\.csv/);
      const twice = await loadWith(
        'twice',
        ...['--assign-users', wrong, '--assign-users', wrong]
      );
      expect(twice.code).toBe(1);
      expect(twice.output).toBe(
        'refresh: --assign-users can be given only once; put every user in one list'
      );
    }, 120_000);

    it('applies --accept-repairs to one community, and refuses a count it cannot read', async () => {
      const manifestOf = async (name: string) =>
        JSON.parse(
          await readFile(
            join(work, name, 'copies', B, 'transform', 'manifest.json'),
            'utf8'
          )
        ) as {
          options: { acceptRepairs: Record<string, number> };
          repairs: {
            communities: Array<{ communityId: number; counted: number }>;
          };
        };
      const plain = await loadWith('counted');
      expect(plain.code, plain.output).toBe(0);
      const counted =
        (await manifestOf('counted')).repairs.communities.find(
          (part) => part.communityId === 10
        )?.counted ?? 0;
      // The exact count of community 10 passes, and the manifest says so.
      const exact = await loadWith(
        'exact',
        ...['--accept-repairs', `10=${counted}`]
      );
      expect(exact.code, exact.output).toBe(0);
      expect((await manifestOf('exact')).options.acceptRepairs).toEqual({
        '10': counted,
      });
      // Any other count stops at transform. The console says how many
      // communities; error.txt names the community, the count and the codes.
      const other = await loadWith(
        'other-count',
        ...['--accept-repairs', `10=${counted + 1}`]
      );
      expect(other.code).toBe(1);
      expect(other.output).toMatch(
        /^refresh: stopped at transform: 1 communities have more rows repaired or left out by the rules than the limits allow\. /m
      );
      expect(other.output).not.toContain(`community 10: ${counted}`);
      const copies = join(work, 'other-count', 'copies');
      const [left] = await readdir(copies);
      expect(await readFile(join(copies, left!, 'error.txt'), 'utf8')).toMatch(
        new RegExp(
          `community 10: ${counted} repaired or left-out rows, but ${counted + 1} approved`
        )
      );
      const wrong = await loadWith(
        'wrong-count',
        ...['--accept-repairs', 'ten']
      );
      expect(wrong.code).toBe(1);
      expect(wrong.output).toBe(
        'refresh: --accept-repairs needs COMMUNITY_ID=COUNT, for example 12=7'
      );
    }, 360_000);
  });

  it('gives the name to one of two loads with the same capture time', async () => {
    const copy = '20261211T000000Z';
    const options = { root, copy, bundleDir: bundle(B), allowManual: true };
    // Both pass the first check of the name before either takes it.
    let waiting = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    const beforeStage = async (stage: string) => {
      if (stage !== 'transform') return;
      waiting += 1;
      if (waiting === 2) release();
      await both;
    };
    const results = await Promise.allSettled([
      loadCopy({ ...options, beforeStage }),
      loadCopy({ ...options, beforeStage }),
    ]);
    const failed = results.filter((r) => r.status === 'rejected');
    expect(failed.map((r) => String(r.reason))).toEqual([
      expect.stringMatching(/stopped at verify \((ENOTEMPTY|EEXIST)\)/),
    ]);
    expect(await current()).toBe(`copies/${copy}`);
    expect(await sha256(join(root, 'current', 'v2.sqlite'))).toBe(
      await sha256(join(root, 'current', 'transform', 'v2.sqlite'))
    );
    expect(await use(A)).toBe(0);
  }, 240_000);
});
