/**
 * #326: an import preview and an import commit take their `files` row locks
 * in one order on PostgreSQL.
 *
 * A preview has two groups of file rows: the uploads it declares and holds,
 * and the files its rows name by UUID and only re-checks. A commit has the
 * same two groups. The commit of an open preview that names two active
 * uploads `A < B` locks `A` first. A preview that locked its two groups in
 * separate phases, declared then named, and declared `B` while naming `A`
 * locked `B` first: each transaction waited for the other, and PostgreSQL
 * aborted one. Locking the union of both groups in ascending id order,
 * before either group is validated or written, removes the inversion.
 *
 * PostgreSQL is the only backend with row locks, and no unit test has a
 * server: these tests drive the real PostgreSQL branch of the repository
 * over a scripted client and assert the statements it sends, in order. The
 * live race belongs to tests/scripts/qa-postgres.
 */
import { describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/postgres-js';
import type postgres from 'postgres';
import {
  ImportsRepository,
  type ImportManifestRowRecord,
} from '../../src/repositories/imports.repository.js';
import type { StoredNormalizedImportData } from '../../src/shared/schemas/imports.js';

interface Statement {
  sql: string;
  params: unknown[];
}

interface ScriptedFile {
  isActive: boolean;
  uploadedBy: number;
}

const COMMUNITY_ID = 1;
const ACTOR_ID = 7;
const NOW = new Date('2026-06-15T12:00:00.000Z');
const MANIFEST_ID = 1;

/** Two uploads whose ids sort `NAMED` first: the inversion needs that. */
const NAMED = 'a0000000-0000-4000-8000-00000000000a';
const DECLARED = 'c0000000-0000-4000-8000-00000000000b';
const SOURCE = '00000000-0000-4000-8000-0000000000ff';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isFileId = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);

/** A file id in the caller's order, numbered from `0`; they sort by number. */
const fileId = (index: number) =>
  `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

/**
 * Column aliases of a `SELECT ... FROM` list or of a `RETURNING` list, in
 * order: what the scripted answers are keyed by.
 */
function columnNames(sql: string): string[] {
  const list =
    /^select (.+?) from "/.exec(sql)?.[1] ?? /returning (.+)$/.exec(sql)?.[1];
  if (list === undefined) return [];
  return list.split(', ').map((item) => {
    const quoted = /"([^"]+)"$/.exec(item.trim());
    return quoted?.[1] ?? item.trim();
  });
}

/** The surface of a postgres.js client that Drizzle's PostgreSQL driver uses. */
interface ScriptedClient {
  options: {
    parsers: Record<string, unknown>;
    serializers: Record<string, unknown>;
  };
  unsafe(
    sql: string,
    params: unknown[]
  ): Promise<unknown[][]> & { values(): Promise<unknown[][]> };
  begin<T>(body: (tx: ScriptedClient) => Promise<T>): Promise<T>;
}

/**
 * A client that answers every statement from `answer` — rows keyed by column
 * alias — and reports each one to `record` first. A transaction is just its
 * callback on the same client.
 */
function scriptedClient(
  record: (statement: Statement) => void,
  answer: (sql: string, params: unknown[]) => Array<Record<string, unknown>>
): ScriptedClient {
  const client: ScriptedClient = {
    options: { parsers: {}, serializers: {} },
    unsafe(sql, params) {
      record({ sql, params });
      const names = columnNames(sql);
      const rows = answer(sql, params).map((row) =>
        names.map((name) => row[name] ?? null)
      );
      return Object.assign(Promise.resolve(rows), {
        values: () => Promise.resolve(rows),
      });
    },
    async begin(body) {
      return body(client);
    },
  };
  return client;
}

/**
 * The PostgreSQL branch of the repository, over a client that answers from a
 * fixed set of `files` rows and records every statement it is asked to run.
 * A statement is a plain function of that set, so the repository decides the
 * order and the test reads it back.
 */
function scriptedPostgres(files: ReadonlyMap<string, ScriptedFile>) {
  const statements: Statement[] = [];
  const manifestRow = (status: string) => ({
    id: MANIFEST_ID,
    community_id: COMMUNITY_ID,
    kind: 'places',
    status,
    created_by: ACTOR_ID,
    source_file_name: 'rows.csv',
    source_file_id: SOURCE,
    mappings: '{}',
    normalized_rows: '{}',
    row_count: 1,
    row_errors: '[]',
    staged_file_ids: JSON.stringify([DECLARED, SOURCE]),
    result_summary: null,
    committed_at: null,
    created_at: NOW.getTime(),
  });
  const answer = (
    sql: string,
    params: unknown[]
  ): Array<Record<string, unknown>> => {
    const fileIds = params.filter(isFileId);
    if (/^select .* from "communities"/.test(sql))
      return [{ id: COMMUNITY_ID }];
    if (/^select .* from "users"/.test(sql)) {
      return [{ id: ACTOR_ID, role: 'editor' }];
    }
    if (/^select count\(\*\) from "import_manifests"/.test(sql)) {
      return [{ 'count(*)': 0 }];
    }
    if (/^select .* from "import_manifests"/.test(sql)) {
      return [manifestRow('previewed')];
    }
    if (/^insert into "import_manifests"/.test(sql)) {
      return [manifestRow('previewed')];
    }
    if (/^select .* from "files"/.test(sql)) {
      return fileIds.flatMap((id) => {
        const file = files.get(id);
        return file
          ? [
              {
                id,
                is_active: file.isActive,
                cultural_restrictions: null,
                uploaded_by: file.uploadedBy,
                community_id: COMMUNITY_ID,
                mime_type: 'image/png',
                original_name: `${id}.png`,
              },
            ]
          : [];
      });
    }
    if (/^update "files"/.test(sql)) {
      return fileIds.filter((id) => files.has(id)).map((id) => ({ id }));
    }
    if (/^insert into "places"/.test(sql)) return [{ id: 1 }];
    if (/^update "import_manifests"/.test(sql)) {
      return [manifestRow('committed')];
    }
    return [];
  };
  const db = drizzle({
    client: scriptedClient(
      (statement) => statements.push(statement),
      answer
    ) as unknown as postgres.Sql,
    logger: undefined,
  });
  return { db, statements };
}

const placeRows = (
  ...attachments: Array<{ fileId: string; stagedByManifest: boolean }>
): StoredNormalizedImportData => ({
  kind: 'places',
  rows: [
    {
      rowNumber: 1,
      name: 'Locked Place',
      normalizedName: 'locked place',
      description: null,
      descriptionPlain: null,
      typeOfPlace: null,
      region: null,
      latitude: null,
      longitude: null,
      attachments: attachments.map((attachment, ordinal) => ({
        fileId: attachment.fileId,
        role: 'place_photo',
        ordinal,
        stagedByManifest: attachment.stagedByManifest,
      })),
    },
  ],
  relatedPlacesToCreate: [],
  relatedSpeakersToCreate: [],
  skippedDuplicates: 0,
  audienceCounts: null,
  validRowCount: 1,
  mediaCounts: {
    stagedCount: attachments.filter((a) => a.stagedByManifest).length,
    existingCount: attachments.filter((a) => !a.stagedByManifest).length,
    totalRefs: attachments.length,
  },
});

/** `SELECT ... FROM "files" ... FOR UPDATE`: a row-lock statement. */
const isFileLock = (statement: Statement) =>
  /^select .* from "files" .*for update$/.test(statement.sql);

/** Any statement that reads or writes `files` rows without locking them. */
const touchesFiles = (statement: Statement) =>
  /"files"/.test(statement.sql) && !isFileLock(statement);

describe('ImportsRepository locks import file rows in one order (PostgreSQL)', () => {
  it('locks a preview’s declared uploads and named files together, ascending, before it holds or checks either', async () => {
    // Declared `B` first and named `A` second: the order that, taken in two
    // phases, inverts against the commit of an open preview naming `A < B`.
    const { db, statements } = scriptedPostgres(
      new Map([
        [NAMED, { isActive: true, uploadedBy: ACTOR_ID }],
        [DECLARED, { isActive: true, uploadedBy: ACTOR_ID }],
      ])
    );
    const outcome = await new ImportsRepository(db).createPreviewManifest({
      communityId: COMMUNITY_ID,
      actorId: ACTOR_ID,
      kind: 'places',
      sourceFileName: 'rows.csv',
      sourceFile: {
        id: SOURCE,
        storageKey: `communities/${COMMUNITY_ID}/imports/${SOURCE}`,
        originalName: 'rows.csv',
        mimeType: 'text/csv',
        byteSize: 3,
        checksum: 'source-checksum',
      },
      stagedMediaFiles: [],
      adoptedMediaFileIds: [DECLARED],
      namedExistingFileIds: [NAMED],
      mappings: {
        headerMappings: {},
        unmappedHeaders: [],
        duplicateStrategy: 'error',
      },
      normalizedRows: placeRows(
        { fileId: NAMED, stagedByManifest: false },
        { fileId: DECLARED, stagedByManifest: true }
      ),
      rowCount: 1,
      rowErrors: [],
      stagedFileIds: [DECLARED],
      now: NOW,
      dailyLimitWindow: null,
    });
    expect(outcome).toMatchObject({ status: 'created' });

    const locks = statements.filter(isFileLock);
    // One statement, both groups, lowest id first ...
    expect(locks.map((lock) => lock.params)).toEqual([[NAMED, DECLARED]]);
    // ... and the database is told the order, so it grants the locks in it.
    expect(locks[0]!.sql).toMatch(/ order by "files"\."id" asc for update$/);

    // Nothing on `files` ran before the lock: neither the hold, nor the
    // named-file re-check, nor the source CSV row.
    const lockedAt = statements.indexOf(locks[0]!);
    expect(statements.slice(0, lockedAt).filter(touchesFiles)).toEqual([]);
    const hold = statements.findIndex((s) => /^update "files"/.test(s.sql));
    const recheck = statements.findIndex((s) =>
      /^select "id", "mime_type", "original_name", "uploaded_by" from "files"/.test(
        s.sql
      )
    );
    expect(hold).toBeGreaterThan(lockedAt);
    expect(recheck).toBeGreaterThan(lockedAt);
  });

  it('keeps the ascending order across lock statements when the two groups outgrow one', async () => {
    // 170 ids split between the groups and reversed in the input: more than
    // one statement, so the order must hold between statements as well.
    const declared = Array.from({ length: 85 }, (_, i) => fileId(2 * i + 1));
    const named = Array.from({ length: 85 }, (_, i) => fileId(2 * i));
    const files = new Map(
      [...declared, ...named].map((id) => [
        id,
        { isActive: true, uploadedBy: ACTOR_ID },
      ])
    );
    const { db, statements } = scriptedPostgres(files);
    const outcome = await new ImportsRepository(db).createPreviewManifest({
      communityId: COMMUNITY_ID,
      actorId: ACTOR_ID,
      kind: 'places',
      sourceFileName: 'rows.csv',
      sourceFile: {
        id: SOURCE,
        storageKey: `communities/${COMMUNITY_ID}/imports/${SOURCE}`,
        originalName: 'rows.csv',
        mimeType: 'text/csv',
        byteSize: 3,
        checksum: 'source-checksum',
      },
      stagedMediaFiles: [],
      adoptedMediaFileIds: [...declared].reverse(),
      namedExistingFileIds: [...named].reverse(),
      mappings: {
        headerMappings: {},
        unmappedHeaders: [],
        duplicateStrategy: 'error',
      },
      normalizedRows: placeRows(
        { fileId: NAMED, stagedByManifest: false },
        { fileId: DECLARED, stagedByManifest: true }
      ),
      rowCount: 1,
      rowErrors: [],
      stagedFileIds: declared,
      now: NOW,
      dailyLimitWindow: null,
    });
    expect(outcome).toMatchObject({ status: 'created' });

    const locks = statements.filter(isFileLock);
    expect(locks.map((lock) => lock.params.length)).toEqual([80, 80, 10]);
    expect(locks.flatMap((lock) => lock.params)).toEqual(
      [...declared, ...named].sort()
    );
    for (const lock of locks) {
      expect(lock.sql).toMatch(/ order by "files"\."id" asc for update$/);
    }
    const lastLockedAt = statements.indexOf(locks.at(-1)!);
    expect(statements.slice(0, lastLockedAt + 1).filter(touchesFiles)).toEqual(
      []
    );
  });

  it('locks a commit’s staged and named files together, ascending, before it validates or writes either', async () => {
    const staged = new Map([
      [NAMED, { isActive: true, uploadedBy: ACTOR_ID }],
      [DECLARED, { isActive: false, uploadedBy: ACTOR_ID }],
    ]);
    const manifest: ImportManifestRowRecord = {
      id: MANIFEST_ID,
      communityId: COMMUNITY_ID,
      kind: 'places',
      status: 'previewed',
      createdBy: ACTOR_ID,
      sourceFileName: 'rows.csv',
      sourceFileId: SOURCE,
      mappings: {
        headerMappings: {},
        unmappedHeaders: [],
        duplicateStrategy: 'error',
      },
      normalizedRows: placeRows(
        { fileId: DECLARED, stagedByManifest: true },
        { fileId: NAMED, stagedByManifest: false }
      ),
      rowCount: 1,
      rowErrors: [],
      stagedFileIds: [DECLARED, SOURCE],
      resultSummary: null,
      committedAt: null,
      createdAt: NOW.getTime(),
    };
    const commit = async (files: ReadonlyMap<string, ScriptedFile>) => {
      const { db, statements } = scriptedPostgres(files);
      const outcome = await new ImportsRepository(db).commitManifest({
        communityId: COMMUNITY_ID,
        actorId: ACTOR_ID,
        actor: {
          id: ACTOR_ID,
          email: null,
          username: null,
          displayName: null,
          passwordHash: 'unused',
          role: 'editor',
          communityId: COMMUNITY_ID,
        },
        manifest,
        now: NOW,
        dailyLimitWindow: null,
      });
      return { outcome, statements };
    };

    // The same order as the preview: `A` (named) before `B` (staged).
    const committed = await commit(staged);
    expect(committed.outcome).toMatchObject({ status: 'committed' });
    const locks = committed.statements.filter(isFileLock);
    expect(locks.map((lock) => lock.params)).toEqual([
      [COMMUNITY_ID, NAMED, DECLARED],
    ]);
    expect(locks[0]!.sql).toMatch(/ order by "files"\."id" asc for update$/);
    const lockedAt = committed.statements.indexOf(locks[0]!);
    expect(
      committed.statements
        .slice(0, lockedAt)
        .filter(
          (s) => touchesFiles(s) || /^(insert|update|delete) /.test(s.sql)
        )
    ).toEqual([]);

    // A named file that is no longer active fails the commit after the lock
    // and before any write: validation never precedes the lock.
    const refused = await commit(
      new Map([
        [NAMED, { isActive: false, uploadedBy: ACTOR_ID }],
        [DECLARED, { isActive: false, uploadedBy: ACTOR_ID }],
      ])
    );
    expect(refused.outcome).toEqual({ status: 'failed_reference' });
    expect(refused.statements.filter(isFileLock)).toHaveLength(1);
    expect(
      refused.statements.filter((s) => /^(insert|update|delete) /.test(s.sql))
    ).toEqual([]);
  });
});
