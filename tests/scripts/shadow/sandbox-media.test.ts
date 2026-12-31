/**
 * Sandbox media (#433): media.sh gives every image/png blob its own PNG, and
 * media.sql states the size and base64 MD5 of each one. A shared PNG would
 * hide a wrong media order from the comparison's byte check.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const fixtures = join(root, 'tests/fixtures/rails');

/** Rows of an INSERT block, by the given row pattern. */
function rows(sql: string, table: string, row: RegExp): RegExpMatchArray[] {
  const found: RegExpMatchArray[] = [];
  const block = new RegExp(
    `INSERT INTO ${table}\\([^)]*\\)\\s*VALUES([\\s\\S]*?);`,
    'g'
  );
  for (const insert of sql.matchAll(block))
    for (const match of insert[1]!.matchAll(row)) found.push(match);
  return found;
}

/** Every file under a directory. */
async function filesIn(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) =>
      entry.isDirectory()
        ? filesIn(join(dir, entry.name))
        : Promise.resolve([join(dir, entry.name)])
    )
  );
  return nested.flat();
}

describe('sandbox media', () => {
  it('writes the PNG whose size and checksum media.sql states', async () => {
    const fixtureSql =
      (await readFile(join(fixtures, 'data.sql'), 'utf8')) +
      (await readFile(join(fixtures, 'edge-data.sql'), 'utf8'));
    const edgeCases = await readFile(
      join(root, 'scripts/shadow/sandbox/edge-cases.sql'),
      'utf8'
    );
    const mediaSql = await readFile(
      join(root, 'scripts/shadow/sandbox/media.sql'),
      'utf8'
    );
    // Blob id -> fixture file name and content type.
    const blob = new Map(
      rows(
        fixtureSql,
        'active_storage_blobs',
        /\((\d+), '([^']+)', '[^']*', '([^']+)'/g
      ).map(([, id, key, type]) => [Number(id), { key: key!, type: type! }])
    );
    // Blob id -> the size and checksum media.sql gives it.
    const stated = new Map(
      [
        ...mediaSql.matchAll(
          /byte_size = (\d+), checksum = '([^']+)' WHERE id = (\d+)/g
        ),
      ].map(([, size, checksum, id]) => [
        Number(id),
        { size: Number(size), checksum: checksum! },
      ])
    );

    const work = await mkdtemp(join(tmpdir(), 'sandbox-media-'));
    const blobs = join(work, 'blobs');
    execFileSync('sh', [join(root, 'scripts/shadow/sandbox/media.sh'), blobs], {
      env: { ...process.env, MEDIA_FIXTURES: join(fixtures, 'blobs') },
    });
    const written = new Map(
      (await filesIn(blobs)).map((file) => [basename(file), file])
    );

    const digest = new Map<number, string>();
    for (const [id, { size, checksum }] of stated) {
      const name = blob.get(id)?.key;
      expect(name, `blob ${id} is in the fixtures`).toBeDefined();
      const file = written.get(name!);
      expect(file, `media.sh writes ${name}`).toBeDefined();
      const bytes = await readFile(file!);
      expect(bytes.length, `size of blob ${id}`).toBe(size);
      const md5 = createHash('md5').update(bytes).digest('base64');
      expect(md5, `checksum of blob ${id}`).toBe(checksum);
      expect(bytes.subarray(0, 8), `PNG of blob ${id}`).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      );
      digest.set(id, md5);
    }

    // The four media of story 1002, from edge-cases.sql, must differ in
    // bytes: a wrong order then shows as a bytes difference.
    const storyOf = new Map(
      rows(edgeCases, 'media', /\((\d+), (\d+), '/g).map(([, media, story]) => [
        Number(media),
        Number(story),
      ])
    );
    const mediaBlobs = rows(
      edgeCases,
      'active_storage_attachments',
      /\(\d+, 'media', 'Media', (\d+), (\d+),/g
    )
      .filter(([, media]) => storyOf.get(Number(media)) === 1002)
      .map(([, , blobId]) => Number(blobId));
    expect(mediaBlobs).toHaveLength(4);
    expect(new Set(mediaBlobs.map((id) => digest.get(id))).size).toBe(4);
    expect(new Set(digest.values()).size).toBe(digest.size);
  });
});
