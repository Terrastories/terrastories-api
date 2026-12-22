import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import Sqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { afterEach, describe, expect, it } from 'vitest';

const exec = promisify(execFile);
let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('scripts/backfill-user-identity.ts', () => {
  it('fills the normalised columns of a SQLite database', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'tsapi-backfill-'));
    const file = path.join(dir, 'backfill.sqlite');
    const db = new Sqlite(file);
    migrate(drizzle(db), { migrationsFolder: 'src/db/migrations' });
    db.prepare(
      `INSERT INTO users
         (email, password_hash, first_name, last_name, role, created_at, updated_at)
       VALUES (?, 'x', 'Ana', 'Silva', 'super_admin', 0, 0)`
    ).run('ÁNA@Example.test');
    db.close();

    const { stdout } = await exec(
      process.execPath,
      ['--import', 'tsx', 'scripts/backfill-user-identity.ts'],
      {
        env: {
          PATH: process.env.PATH ?? '',
          NODE_ENV: 'development',
          DATABASE_URL: file,
        },
      }
    );

    expect(stdout).toContain('scanned=1, updated=1, drifted=0');
    const after = new Sqlite(file, { readonly: true });
    expect(
      after.prepare('SELECT email_normalized, display_name FROM users').get()
    ).toEqual({
      email_normalized: 'ána@example.test',
      display_name: 'Ana Silva',
    });
    after.close();
  }, 60_000);
});
