/**
 * Proves that a D1 dump holds one community and nothing else, before any of it
 * is uploaded (scripts/shadow/REFRESH-CLOUDFLARE.md).
 *
 *   tsx one-community.ts <sql-out dir> <community slug>
 *
 * It runs the SQL files, as D1 would, in an empty database in memory, and reads
 * the result: the files are checked, not the database they were made from.
 * Prints table names, counts and the hash that identifies the dump, never a
 * value.
 */
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MIGRATIONS = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../src/db/migrations'
);
/** The loader's own record of the files it applied. */
const LEDGER = '_rails_migration_load';

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

export function checkOneCommunity(
  sqlOut: string,
  slug: string
): { rows: number; objects: number; dump: string } {
  const refuse = (what: string): never => {
    throw new Error('refused: ' + what);
  };
  const db = new Database(':memory:');
  try {
    for (const { tag } of readJson(join(MIGRATIONS, 'meta/_journal.json'))
      .entries as { tag: string }[])
      db.exec(readFileSync(join(MIGRATIONS, tag + '.sql'), 'utf8'));
    const { files, verify } = readJson(join(sqlOut, 'd1-import.json')) as {
      files: string[];
      verify: string;
    };
    for (const file of [...files, verify])
      db.exec(readFileSync(join(sqlOut, file), 'utf8'));

    const communities = db
      .prepare('SELECT id, slug FROM communities')
      .all() as { id: number; slug: string }[];
    const [community] = communities;
    if (!community || communities.length > 1 || community.slug !== slug)
      return refuse(
        `the dump holds ${communities.length} communities, or not the one named`
      );

    let rows = 1;
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
      )
      .pluck()
      .all() as string[];
    for (const table of tables) {
      if (table === 'communities' || table === LEDGER) continue;
      const count = (where = '') =>
        db
          .prepare(`SELECT COUNT(*) FROM "${table}" ${where}`)
          .pluck()
          .get() as number;
      const total = count();
      if (total === 0) continue;
      const columns = db.pragma(`table_info("${table}")`) as { name: string }[];
      if (!columns.some(({ name }) => name === 'community_id'))
        refuse(`rows of ${table} belong to no community`);
      // IS NOT also counts NULL: a user without a community is a system user.
      const others = count(`WHERE community_id IS NOT ${community.id}`);
      if (others > 0)
        refuse(`${others} rows of ${table} are not of this community`);
      rows += total;
    }

    // The upload takes its list from this file, so it must match the rows.
    const line = (key: unknown, sha256: unknown) => `${key} ${sha256}`;
    const { objects } = readJson(join(sqlOut, 'r2-upload-manifest.json')) as {
      objects: { key: string; sha256: string }[];
    };
    const stored = db
      .prepare('SELECT storage_key, checksum FROM files')
      .all() as { storage_key: string; checksum: string }[];
    const uploads = objects.map((o) => line(o.key, o.sha256)).sort();
    const expected = stored.map((f) => line(f.storage_key, f.checksum)).sort();
    if (
      uploads.join('\n') !== expected.join('\n') ||
      !objects.every((o) => o.key.startsWith(`communities/${community.id}/`))
    )
      refuse('the media to upload are not the files of this community');
    // The loader puts a hash of the whole dump in its first file.
    const dump = db
      .prepare(`SELECT sha256 FROM ${LEDGER} ORDER BY file LIMIT 1`)
      .pluck()
      .get() as string;
    return { rows, objects: objects.length, dump };
  } finally {
    db.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const [sqlOut, slug] = process.argv.slice(2);
  if (!sqlOut || !slug) {
    console.error('usage: one-community.ts <sql-out dir> <community slug>');
    process.exitCode = 2;
  } else
    try {
      const { rows, objects, dump } = checkOneCommunity(sqlOut, slug);
      console.log(`one community only: ${rows} rows, ${objects} media files`);
      console.log('dump ' + dump);
    } catch (error) {
      const { name, message } = error as Error;
      // The message of SQLite could hold a value.
      console.error(
        message.startsWith('refused: ') ? message : 'refused: ' + name
      );
      process.exitCode = 1;
    }
}
