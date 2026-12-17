/**
 * Migration 0022 (themes indexes, #192): SQLite/D1 gain the four indexes
 * PostgreSQL already has on themes, without losing existing theme rows.
 * Before 0022 there are no themes indexes; after it, the applied set must
 * match the PostgreSQL names, columns and order exactly.
 */
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { afterEach, describe, expect, it } from 'vitest';

const full = 'src/db/migrations';

const expectedIndexes = [
  { name: 'idx_themes_community_id', columns: ['community_id'] },
  { name: 'idx_themes_active', columns: ['active'] },
  { name: 'idx_themes_name', columns: ['name'] },
  {
    name: 'idx_themes_community_active',
    columns: ['community_id', 'active'],
  },
] as const;

/** Migrations folder holding entries up to and including `lastTag`. */
function migrationsThrough(lastTag: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'mig-through-'));
  mkdirSync(join(dir, 'meta'), { recursive: true });
  const journal = JSON.parse(
    readFileSync(join(full, 'meta', '_journal.json'), 'utf8')
  ) as { entries: Array<{ tag: string }> };
  const end = journal.entries.findIndex((e) => e.tag === lastTag);
  if (end < 0) {
    throw new Error(`Migration tag not found in _journal.json: ${lastTag}`);
  }
  const entries = journal.entries.slice(0, end + 1);
  writeFileSync(
    join(dir, 'meta', '_journal.json'),
    JSON.stringify({ ...journal, entries }, null, 2)
  );
  for (const entry of entries) {
    copyFileSync(join(full, `${entry.tag}.sql`), join(dir, `${entry.tag}.sql`));
  }
  return dir;
}

function appliedThemesIndexes(db: Database.Database) {
  return (
    db.prepare('PRAGMA index_list(themes)').all() as Array<{
      name: string;
      unique: number;
      origin: string;
    }>
  )
    .filter((row) => row.origin === 'c')
    .map((row) => ({
      name: row.name,
      unique: row.unique,
      columns: (
        db.prepare(`PRAGMA index_info(${row.name})`).all() as Array<{
          seqno: number;
          name: string;
        }>
      )
        .slice()
        .sort((a, b) => a.seqno - b.seqno)
        .map((column) => column.name),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

describe('0022_themes_indexes', () => {
  const openDbs: Database.Database[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    while (openDbs.length > 0) openDbs.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adds the four PostgreSQL-parity indexes and keeps existing themes', () => {
    const before0022 = migrationsThrough('0021_users_email_nullable');
    tempDirs.push(before0022);

    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    openDbs.push(db);
    migrate(drizzle(db), { migrationsFolder: before0022 });
    expect(appliedThemesIndexes(db)).toEqual([]);

    const now = Date.now();
    db.prepare(
      "INSERT INTO communities (id, name, slug, created_at, updated_at) VALUES (1, 'c', 'c', ?, ?)"
    ).run(now, now);
    db.prepare(
      "INSERT INTO themes (id, name, active, community_id, created_at, updated_at) VALUES (1, 'Default', 1, 1, ?, ?)"
    ).run(now, now);

    migrate(drizzle(db), { migrationsFolder: full });

    expect(db.prepare('SELECT id, name FROM themes').all()).toEqual([
      { id: 1, name: 'Default' },
    ]);
    expect(appliedThemesIndexes(db)).toEqual(
      expectedIndexes
        .map((index) => ({ ...index, unique: 0 }))
        .sort((a, b) => a.name.localeCompare(b.name))
    );
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('creates the same indexes on a fresh database', () => {
    const db = new Database(':memory:');
    openDbs.push(db);

    migrate(drizzle(db), { migrationsFolder: full });

    expect(appliedThemesIndexes(db).map((index) => index.name)).toEqual(
      expectedIndexes.map((index) => index.name).sort()
    );
  });
});
