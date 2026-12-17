/**
 * Migration 0021 (migrator D1): users.email becomes nullable without losing
 * rows, indexes, triggers or child-table references.
 */
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { describe, expect, it } from 'vitest';

const full = 'src/db/migrations';

/**
 * A migrations folder holding every entry before 0021. Cutting the journal
 * at 0021 (rather than filtering that one entry out) matters: with 0022
 * still present, the first migrate() would apply 0022 and record a newer
 * journal position than 0021, so the second migrate() would then skip 0021
 * entirely. Slicing also keeps this correct when later migrations arrive.
 */
function migrationsBefore0021(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mig-before-0021-'));
  mkdirSync(join(dir, 'meta'), { recursive: true });
  const journal = JSON.parse(
    readFileSync(join(full, 'meta', '_journal.json'), 'utf8')
  ) as { entries: Array<{ tag: string }> };
  const end = journal.entries.findIndex(
    (e) => e.tag === '0021_users_email_nullable'
  );
  if (end < 0) {
    throw new Error(
      'Migration tag not found in _journal.json: 0021_users_email_nullable'
    );
  }
  const entries = journal.entries.slice(0, end);
  writeFileSync(
    join(dir, 'meta', '_journal.json'),
    JSON.stringify({ ...journal, entries }, null, 2)
  );
  for (const entry of entries) {
    copyFileSync(join(full, `${entry.tag}.sql`), join(dir, `${entry.tag}.sql`));
  }
  return dir;
}

describe('0021_users_email_nullable', () => {
  it('keeps data, indexes and triggers and allows NULL emails', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    migrate(drizzle(db), { migrationsFolder: migrationsBefore0021() });
    const now = Date.now();
    db.prepare(
      "INSERT INTO communities (id, name, slug, created_at, updated_at) VALUES (1, 'c', 'c', ?, ?)"
    ).run(now, now);
    db.prepare(
      "INSERT INTO users (id, email, password_hash, first_name, last_name, community_id, created_at, updated_at) VALUES (1, 'a@example.test', 'x', '', '', 1, ?, ?)"
    ).run(now, now);
    db.prepare(
      'INSERT INTO sessions (id, token_hash, user_id, expires_at) VALUES (?, ?, 1, ?)'
    ).run('s1', 'h'.repeat(8), now + 1000);

    migrate(drizzle(db), { migrationsFolder: full });

    expect(db.prepare('SELECT email FROM users WHERE id = 1').get()).toEqual({
      email: 'a@example.test',
    });
    expect(db.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({
      n: 1,
    });
    const info = db
      .prepare(
        "SELECT \"notnull\" AS nn FROM pragma_table_info('users') WHERE name = 'email'"
      )
      .get() as { nn: number };
    expect(info.nn).toBe(0);
    for (const id of [2, 3]) {
      db.prepare(
        "INSERT INTO users (id, email, password_hash, first_name, last_name, community_id, created_at, updated_at) VALUES (?, NULL, 'x', '', '', 1, ?, ?)"
      ).run(id, now, now);
    }
    const indexes = (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'users'"
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(indexes).toContain('users_email_community_unique');
    expect(indexes).toContain('idx_users_community_email');
    // a duplicate non-null email in one community is still rejected
    expect(() =>
      db
        .prepare(
          "INSERT INTO users (id, email, password_hash, first_name, last_name, community_id, created_at, updated_at) VALUES (9, 'a@example.test', 'x', '', '', 1, ?, ?)"
        )
        .run(now, now)
    ).toThrow();
    expect(db.pragma('foreign_key_check')).toEqual([]);
    const trigger = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name='users_revoke_sessions'"
      )
      .get();
    expect(trigger).toBeDefined();
    db.close();
  });
});
