/**
 * Restore drill, Cloudflare D1 profile (#136), offline.
 *
 * The dump is the real one. A D1 database of the local runtime (Miniflare's
 * workerd) is migrated and seeded through its binding, then exported with
 * `PRAGMA miniflare_d1_export`: the exporter `wrangler d1 export --local`
 * runs (dumpSql in miniflare's d1/database.worker.js), which writes each table
 * followed by its rows and every index after the last row. Replayed into an
 * empty database as it stands, that order stops at the first row of a child
 * table whose foreign key needs one of those indexes (`speakers` -> `places`,
 * #186) with `foreign key mismatch`: `PRAGMA defer_foreign_keys` does not
 * defer it. The drill asserts that failure, then takes the step a restore
 * needs (scripts/ops/d1-export-reorder.ts, docs/OPERATIONS-GOVERNANCE.md 6.5)
 * and restores the result:
 *
 *  - replayed into a fresh SQLite in one transaction, foreign keys on, for
 *    identical counts, per-table checksums and the ownership invariants;
 *  - replayed into the empty D1 binding of the bundled Worker and served, but
 *    only after the post-restore credential purge: on D1 that is the R1a
 *    emergency global session revocation the runbook gives an operator,
 *    followed by its restore-only block (export tokens and the password-reset
 *    and remember-me columns of users), both read from the runbook itself so
 *    the drill runs exactly what it says.
 *
 * No Cloudflare call is made. The export is the local exporter's: a remote
 * Cloudflare export has not been compared with it.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Sqlite from 'better-sqlite3';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { tablesFor } from '../../src/db/dialect.js';
import { applyPostRestoreSqlite } from '../../scripts/ops/post-restore.js';
import {
  reorderD1Export,
  splitSqlStatements,
} from '../../scripts/ops/d1-export-reorder.js';
import { makeServerSecret } from '../hono/auth-test-utils.js';
import {
  applyD1Migrations,
  bundleWorkerModule,
  startWorkerRuntime,
  type MiniflareD1Database,
} from '../helpers/worker-runtime.js';
import {
  DRILL_ACCOUNTS,
  DRILL_ORIGIN,
  DRILL_T0,
  DRILL_VIEWER_CODE,
  OWNERSHIP_INVARIANTS,
  diffSnapshots,
  digestRows,
  get,
  login,
  migrationVersion,
  seedDrillDataset,
  snapshotSqlite,
  writeDrillReport,
  type DrillApp,
  type DrillIds,
  type Snapshot,
} from './drill-helpers.js';

const open: Sqlite.Database[] = [];
afterEach(() => {
  while (open.length > 0) open.pop()?.close();
});

/** A D1 runtime with no Worker code: its databases start empty. */
const startD1Runtime = (databases: string[]) =>
  new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: `export default { fetch() { return new Response('ok'); } };`,
      // Same date as tests/helpers/worker-runtime.ts.
      compatibilityDate: '2026-04-26',
      d1Databases: databases,
    })
  );

/**
 * The local exporter's dump of a D1 database, one statement per entry, in the
 * order `wrangler d1 export --local` writes it.
 */
const exportD1 = async (d1: MiniflareD1Database): Promise<string[]> =>
  (
    await d1
      .prepare('PRAGMA miniflare_d1_export(?,?,?);')
      .bind(0, 0)
      .raw<string[]>()
  )[0];

/** A migrated, seeded D1 database of the local runtime, ready to export. */
async function seedD1Source(d1: MiniflareD1Database) {
  await applyD1Migrations(d1);
  const orm = drizzleD1(d1 as unknown as Parameters<typeof drizzleD1>[0]);
  const ids = await seedDrillDataset(orm);
  return { orm, ids };
}

/** Every table of a D1 database, read back through its binding and digested. */
async function snapshotD1(d1: MiniflareD1Database): Promise<Snapshot> {
  // The exporter's own filter: no table of the runtime's own.
  const { results } = await d1
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name"
    )
    .all<{ name: string }>();
  const out: Snapshot = {};
  for (const { name } of results)
    out[name] = digestRows(
      (await d1.prepare(`SELECT * FROM "${name}"`).all()).results as Array<
        Record<string, unknown>
      >
    );
  return out;
}

/** What a D1 database holds that an import made: no internal table of its own. */
const userObjects = async (d1: MiniflareD1Database): Promise<number> =>
  (
    await d1
      .prepare(
        "SELECT count(*) AS n FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'"
      )
      .first<{ n: number }>()
  )?.n ?? -1;

/** Replay an export text into a fresh SQLite in one transaction. */
function importSql(sql: string): Sqlite.Database {
  const db = new Sqlite(':memory:');
  open.push(db);
  db.pragma('foreign_keys = ON');
  db.exec(`BEGIN;\n${sql}\nCOMMIT;`);
  return db;
}

const count = (db: Sqlite.Database, sql: string) =>
  (db.prepare(sql).get() as { n: number }).n;

/** The failure an operator meets importing the export as it stands. */
const FOREIGN_KEY_MISMATCH = /foreign key mismatch - "\w+" referencing "\w+"/;

/** The runbook, docs/OPERATIONS-GOVERNANCE.md. */
const runbook = () =>
  readFileSync(
    path.join(process.cwd(), 'docs/OPERATIONS-GOVERNANCE.md'),
    'utf8'
  );

/** An SQL block of the runbook: the one that starts with `first`. */
function runbookSqlBlock(first: string): string {
  const block = [...runbook().matchAll(/```sql\n([\s\S]*?)```/g)]
    .map((match) => match[1])
    .find((text) => text.startsWith(first));
  if (!block) throw new Error(`runbook: no SQL block starts with ${first}`);
  return block;
}

/**
 * The D1 credential revocation the runbook gives an operator after a restore
 * (docs/OPERATIONS-GOVERNANCE.md 6.4 step 2 and section 3, R1a): on D1 there
 * is no post-restore.ts; `revoke-all.sql` is this SQL with the run id
 * substituted, run through `wrangler d1 execute <DB_NAME> --remote --file`.
 * Read from the document, so the drill runs exactly what the operator is told.
 */
function revokeAllSqlFromRunbook(runId: string): string[] {
  const block = runbookSqlBlock('UPDATE login_codes');
  expect(block).toContain('@RUN_ID@');
  expect(block).not.toMatch(/BEGIN|COMMIT/); // D1 rejects them
  return splitSqlStatements(block.replaceAll('@RUN_ID@', runId));
}

/**
 * The rest of the D1 post-restore purge (docs/OPERATIONS-GOVERNANCE.md 6.5,
 * the restore-only block): R1a leaves the export tokens and the
 * password-reset and remember-me columns of users as the backup held them.
 * `post-restore-d1.sql` is this SQL, run the same way, after R1a.
 */
function restoreOnlyPurgeFromRunbook(): string[] {
  const block = runbookSqlBlock('DELETE FROM export_tokens');
  expect(block).not.toMatch(/BEGIN|COMMIT/); // D1 rejects them
  return splitSqlStatements(block);
}

/** The two checks of that block, as the runbook words them: both must be 0. */
const EXPORT_TOKENS_LEFT = 'SELECT count(*) FROM export_tokens';
const USER_CREDENTIALS_LEFT =
  'SELECT count(*) FROM users WHERE reset_password_token IS NOT NULL OR reset_password_sent_at IS NOT NULL OR remember_created_at IS NOT NULL';

/**
 * The contract's answer to a hidden row, a missing id and a cross-community
 * id alike: `404 { "error": "Not found" }` (SPEC-V2 section 6.4a; route
 * registry, Error envelope).
 */
async function expectNotFound(res: Response): Promise<void> {
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ error: 'Not found' });
}

describe('D1 export/import restore drill (#136)', () => {
  it('re-imports the reordered export of the real exporter with identical counts, checksums and invariants; the export as written does not import', async () => {
    const runtime = startD1Runtime(['SOURCE', 'EMPTY']);
    try {
      const source = await runtime.getD1Database('SOURCE');
      await seedD1Source(source);
      // High-water mark above the highest live id: create then delete
      // community 3.
      await source
        .prepare(
          "INSERT INTO communities (name, slug, locale, public_stories, is_active, created_at, updated_at) VALUES ('Gone', 'gone', 'en', 0, 1, 1, 1)"
        )
        .run();
      await source.prepare("DELETE FROM communities WHERE slug = 'gone'").run();
      const before = await snapshotD1(source);

      const started = Date.now();
      const exported = await exportD1(source);
      const dump = exported.join('\n') + '\n';
      const restorable = reorderD1Export(dump);
      const restored = importSql(restorable.text);
      const elapsedMs = Date.now() - started;

      // Shape of the export, the exporter's own: the header first, each
      // table's rows before every index.
      expect(dump.startsWith('PRAGMA defer_foreign_keys=TRUE;\n')).toBe(true);
      const firstRow = exported.findIndex((statement) =>
        statement.startsWith('INSERT INTO')
      );
      const firstIndex = exported.findIndex((statement) =>
        /^CREATE (?:UNIQUE )?INDEX/.test(statement)
      );
      expect(firstRow).toBeGreaterThan(0);
      expect(firstRow).toBeLessThan(firstIndex);
      expect(dump).toMatch(
        /INSERT INTO "sqlite_sequence" \("name","seq"\) VALUES\('communities',3\);/
      );

      // The export as written does not restore, into a SQLite either...
      expect(() => importSql(dump)).toThrow(FOREIGN_KEY_MISMATCH);
      // ...or into an empty database of the D1 runtime, where it stops with
      // nothing restored (a D1 batch is one transaction).
      const empty = await runtime.getD1Database('EMPTY');
      await expect(
        empty.batch(exported.map((statement) => empty.prepare(statement)))
      ).rejects.toThrow(FOREIGN_KEY_MISMATCH);
      expect(await userObjects(empty)).toBe(0);

      // The operator step moves the statements; it rewrites none.
      expect(restorable.statementsIn).toBe(exported.length);
      expect(restorable.headerAdded).toBe(false);
      expect([...restorable.statements].sort()).toEqual([...exported].sort());

      const after = snapshotSqlite(restored);
      expect(diffSnapshots(before, after)).toEqual([]);
      expect(after.stories!.count).toBe(3);
      expect(restored.pragma('foreign_key_check')).toEqual([]);
      expect(restored.pragma('integrity_check', { simple: true })).toBe('ok');
      for (const [name, query] of Object.entries(OWNERSHIP_INVARIANTS)) {
        expect({ name, violations: restored.prepare(query).all() }).toEqual({
          name,
          violations: [],
        });
      }

      // Triggers survive the round trip: deactivating a user revokes its
      // sessions.
      const triggerSql =
        "SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'";
      expect(count(restored, triggerSql)).toBe(
        (await source.prepare(triggerSql).first<{ n: number }>())?.n
      );
      expect(count(restored, triggerSql)).toBeGreaterThan(0);
      restored
        .prepare(
          'UPDATE users SET is_active = 0 WHERE id = (SELECT user_id FROM sessions LIMIT 1)'
        )
        .run();
      expect(count(restored, 'SELECT count(*) AS n FROM sessions')).toBe(0);

      // Post-restore step on a fresh import: sessions gone, codes/tokens
      // superseded.
      const second = importSql(restorable.text);
      const fixed = applyPostRestoreSqlite(second);
      expect(fixed.sessionsDeleted).toBeGreaterThan(0);
      expect(fixed.loginCodesSuperseded).toBeGreaterThan(0);
      expect(fixed.claimTokensSuperseded).toBeGreaterThan(0);
      expect(count(second, 'SELECT count(*) AS n FROM sessions')).toBe(0);
      expect(
        count(
          second,
          'SELECT count(*) AS n FROM login_codes WHERE superseded_at IS NULL'
        )
      ).toBe(0);

      // The deleted high-water id is never reused: the next id follows it.
      const next = restored
        .prepare(
          "INSERT INTO communities (name, slug, locale, public_stories, is_active, created_at, updated_at) VALUES ('Next', 'next', 'en', 0, 1, 1, 1)"
        )
        .run();
      expect(Number(next.lastInsertRowid)).toBe(4);

      writeDrillReport('d1', {
        backup: 'wrangler d1 export (the local exporter, through Miniflare)',
        schema: migrationVersion('sqlite'),
        reorder: restorable.counts,
        tables: after,
        dumpBytes: Buffer.byteLength(dump),
        timingsMs: { exportReorderAndImport: elapsedMs },
      });
    } finally {
      await runtime.dispose();
    }
  }, 120_000);

  it('serves the export reordered into an empty D1 binding, after the runbook credential purge: login, community-only story read, public read, refusals', async () => {
    // Built at run time (never a literal), in the 64-hex shape a token must have.
    const liveToken = randomBytes(32).toString('hex');
    const sourceRuntime = startD1Runtime(['SOURCE']);
    let before: Snapshot;
    let exported: string[];
    let ids: DrillIds;
    let communityStoryId: number;
    try {
      const source = await sourceRuntime.getD1Database('SOURCE');
      const { orm, ids: seeded } = await seedD1Source(source);
      ids = seeded;
      const tables = tablesFor(orm);
      // The story only its own community may read (visibility `community`,
      // SPEC-V2 section 6.4a). The seeded "restricted" row is hidden for every
      // role by the #162 override, own-community editors included, so no
      // account can be the one that reads it.
      const [communityStory] = await orm
        .insert(tables.stories)
        .values({
          communityId: ids.alpha,
          title: 'Alpha Community Story',
          slug: 'alpha-community',
          language: 'en',
          privacyLevel: 'members_only',
          isRestricted: false,
          createdAt: DRILL_T0,
          updatedAt: DRILL_T0,
        })
        .returning({ id: tables.stories.id });
      communityStoryId = communityStory.id;
      // The Worker answers an administrator outside /v2/auth/* only once the
      // account holds a recovery code (#254).
      await orm.insert(tables.loginCodes).values({
        userId: ids.adminBeta,
        communityId: ids.beta,
        purpose: 'recovery',
        codeHash: 'drill-recovery-sentinel',
        createdBy: ids.adminBeta,
        createdAt: Date.now(),
      });
      // A session that is live at backup time (the seeded one has expired).
      await orm.insert(tables.sessions).values({
        id: 'drill-session-live',
        tokenHash: createHash('sha256').update(liveToken).digest('hex'),
        userId: ids.editorAlpha,
        expiresAt: Date.now() + 12 * 3600 * 1000,
        kind: 'standard',
        createdAt: Date.now(),
      });
      // Credentials R1a does not purge (governance 6.5, the restore-only
      // block): an export job with its download token (built at run time,
      // never a literal), and the password-reset and remember-me columns of
      // users. One account holds all three columns and three others one each,
      // so a block that clears or selects fewer than the three leaves a row
      // behind.
      const nowMs = Date.now();
      const resetToken = randomBytes(16).toString('hex');
      await source
        .prepare(
          "INSERT INTO export_jobs (id, community_id, requested_by, status, created_at, expires_at) VALUES ('drill-export-job', ?, ?, 'ready', ?, ?)"
        )
        .bind(ids.alpha, ids.adminAlpha, nowMs, nowMs + 3600_000)
        .run();
      await source
        .prepare(
          "INSERT INTO export_tokens (job_id, community_id, requested_by, artifact, token_hash, created_at, expires_at) VALUES ('drill-export-job', ?, ?, 'manifest', ?, ?, ?)"
        )
        .bind(
          ids.alpha,
          ids.adminAlpha,
          createHash('sha256').update(randomBytes(16)).digest('hex'),
          nowMs,
          nowMs + 3600_000
        )
        .run();
      await source
        .prepare(
          'UPDATE users SET reset_password_token = ?, reset_password_sent_at = ?, remember_created_at = ? WHERE id = ?'
        )
        .bind(resetToken, nowMs, nowMs, ids.viewerAlpha)
        .run();
      await source
        .prepare('UPDATE users SET remember_created_at = ? WHERE id = ?')
        .bind(nowMs, ids.adminAlpha)
        .run();
      await source
        .prepare('UPDATE users SET reset_password_sent_at = ? WHERE id = ?')
        .bind(nowMs, ids.adminBeta)
        .run();
      await source
        .prepare('UPDATE users SET reset_password_token = ? WHERE id = ?')
        .bind(resetToken, ids.editorAlpha)
        .run();
      before = await snapshotD1(source);
      exported = await exportD1(source);
    } finally {
      await sourceRuntime.dispose();
    }

    // The restore: the export's statements replay into the empty D1 binding of
    // the Worker runtime as one batch (a D1 batch is one transaction, as the
    // import above is), and the bundled src/worker.ts serves that binding.
    const mf = startWorkerRuntime(
      await bundleWorkerModule(
        `import worker from './src/worker.js';\nexport default worker;`
      ),
      { ENVIRONMENT: 'test', AUTH_SERVER_SECRET: makeServerSecret() }
    );
    try {
      const d1 = await mf.getD1Database('DB');
      // As written, the export stops at its first dependent row and restores
      // nothing: without the reorder this drill cannot get past this line.
      await expect(
        d1.batch(exported.map((statement) => d1.prepare(statement)))
      ).rejects.toThrow(FOREIGN_KEY_MISMATCH);
      expect(await userObjects(d1)).toBe(0);

      // Operator step (governance 6.5): reorder the export, then import it.
      const restorable = reorderD1Export(exported.join('\n') + '\n');
      await d1.batch(
        restorable.statements.map((statement) => d1.prepare(statement))
      );
      // Read back through the binding: every table is as the export holds it.
      expect(diffSnapshots(before, await snapshotD1(d1))).toEqual([]);
      expect(
        (await d1.prepare('PRAGMA foreign_key_check').all()).results
      ).toEqual([]);
      const countIn = async (sql: string, ...values: unknown[]) =>
        Object.values(
          (await d1
            .prepare(sql)
            .bind(...values)
            .first<Record<string, number>>()) ?? {}
        )[0];

      // Miniflare takes and returns its runtime's own request and response types.
      const app: DrillApp = {
        request: (url, init) =>
          mf.dispatchFetch(
            url,
            init as unknown as Parameters<typeof mf.dispatchFetch>[1]
          ) as unknown as Promise<Response>,
      };
      const communityPath = `/v2/stories/${communityStoryId}`;
      const held = `ts_session=${liveToken}`;

      // Why the purge is not optional (governance 6.5 rule 3): as restored,
      // the database still authenticates a session the backup holds.
      const revived = await get(app, '/v2/auth/me', held);
      expect(revived.status).toBe(200);
      expect(await revived.json()).toMatchObject({
        user: { id: ids.editorAlpha },
      });
      // It also still holds what R1a does not purge (governance 6.5, the
      // restore-only block): the download token of the export job, and the
      // password-reset and remember-me columns of four accounts.
      expect(await countIn(EXPORT_TOKENS_LEFT)).toBe(1);
      expect(await countIn(USER_CREDENTIALS_LEFT)).toBe(4);

      // Post-restore step, the runbook's for D1: the R1a file, statement by
      // statement as `wrangler d1 execute --file` runs it, before serving.
      const runId = randomUUID();
      for (const statement of revokeAllSqlFromRunbook(runId))
        await d1.prepare(statement).run();
      // ...and its three checks, as the runbook words them.
      expect(await countIn('SELECT count(*) FROM sessions')).toBe(0);
      expect(
        await countIn(
          'SELECT count(*) FROM login_codes WHERE used_at IS NULL AND superseded_at IS NULL'
        )
      ).toBe(0);
      expect(
        await countIn(
          'SELECT count(*) FROM claim_tokens WHERE consumed_at IS NULL AND superseded_at IS NULL'
        )
      ).toBe(0);
      expect(
        await countIn(
          "SELECT count(*) FROM audit_entries WHERE action = 'security.sessions.revoke_all' AND resource_ids = ?",
          JSON.stringify([runId])
        )
      ).toBe(1);
      // R1a is also the emergency revocation and stops there: both counts
      // are what they were.
      expect(await countIn(EXPORT_TOKENS_LEFT)).toBe(1);
      expect(await countIn(USER_CREDENTIALS_LEFT)).toBe(4);

      // The rest of the post-restore step (governance 6.5): the restore-only
      // block, the same way, after R1a and before a request is served...
      for (const statement of restoreOnlyPurgeFromRunbook())
        await d1.prepare(statement).run();
      // ...and its two checks, as the runbook words them.
      expect(await countIn(EXPORT_TOKENS_LEFT)).toBe(0);
      expect(await countIn(USER_CREDENTIALS_LEFT)).toBe(0);
      // The runbook states these two checks beside the block it gives.
      expect(runbook()).toContain(`\`${EXPORT_TOKENS_LEFT}\``);
      expect(runbook()).toContain(`\`${USER_CREDENTIALS_LEFT}\``);
      // Nothing else moved: the export job keeps its row, so does every account.
      expect(await countIn('SELECT count(*) FROM export_jobs')).toBe(1);
      expect(await countIn('SELECT count(*) FROM users')).toBe(
        before.users!.count
      );

      // The session from before the backup no longer authenticates...
      expect((await get(app, '/v2/auth/me', held)).status).toBe(401);
      // ...and the login code from before the backup no longer redeems.
      const redeem = (code: string) =>
        app.request(`${DRILL_ORIGIN}/v2/auth/recovery/redeem`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            code,
            identifier: DRILL_ACCOUNTS.viewerAlpha,
            communitySlug: 'drill-alpha',
          }),
        });
      expect((await redeem(DRILL_VIEWER_CODE)).status).toBe(401);

      // The purge superseded every recovery code, the beta administrator's
      // too, and the Worker refuses an administrator without one (#254). After
      // a real restore the administrator regenerates them; this is the row
      // that regeneration writes.
      await d1
        .prepare(
          'INSERT INTO login_codes (user_id, community_id, purpose, code_hash, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .bind(
          ids.adminBeta,
          ids.beta,
          'recovery',
          'drill-recovery-regenerated',
          ids.adminBeta,
          Date.now()
        )
        .run();

      // A restored account signs in with the password it had at backup time...
      const editor = await login(
        app,
        DRILL_ACCOUNTS.editorAlpha,
        'drill-alpha'
      );
      expect(editor).toMatch(/^ts_session=[^;]+$/);
      const me = await get(app, '/v2/auth/me', editor);
      expect(me.status).toBe(200);
      expect(await me.json()).toMatchObject({
        user: {
          id: ids.editorAlpha,
          email: DRILL_ACCOUNTS.editorAlpha,
          role: 'editor',
          communityId: ids.alpha,
        },
      });
      // ...and reads the story only its community may read.
      const story = await get(app, communityPath, editor);
      expect(story.status).toBe(200);
      expect(await story.json()).toMatchObject({
        data: {
          id: communityStoryId,
          title: 'Alpha Community Story',
          visibility: 'community',
        },
      });
      // The #162 row stays hidden to that account too.
      await expectNotFound(
        await get(app, `/v2/stories/${ids.storyAlphaRestricted}`, editor)
      );

      // Anonymous reads the public story...
      const publicPath = `/v2/public/communities/drill-alpha/stories`;
      const publicStory = await get(
        app,
        `${publicPath}/${ids.storyAlphaPublic}`
      );
      expect(publicStory.status).toBe(200);
      expect(await publicStory.json()).toMatchObject({
        data: {
          id: ids.storyAlphaPublic,
          title: 'Alpha Public Story',
          visibility: 'public',
        },
      });
      // ...and is denied the community-only story: the hidden-row 404 on the
      // public surface, the session gate's 401 on the authenticated route.
      await expectNotFound(await get(app, `${publicPath}/${communityStoryId}`));
      expect((await get(app, communityPath)).status).toBe(401);

      // An account of the other community is denied it as well.
      const foreign = await login(app, DRILL_ACCOUNTS.adminBeta, 'drill-beta');
      await expectNotFound(await get(app, communityPath, foreign));
    } finally {
      await mf.dispose();
    }
  }, 120_000);
});
