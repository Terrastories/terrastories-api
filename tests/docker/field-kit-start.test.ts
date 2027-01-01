import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Runs the script the field-kit tileserver runs at each start, as it runs it.
const script = path.resolve('config/tileserver/field-kit-start.mjs');
const root = process.getuid?.() === 0;

let work: string;
let tiles: string;

beforeEach(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'field-kit-start-'));
  tiles = path.join(work, 'tiles');
  for (const folder of ['mbtiles', 'styles', 'fonts', 'sprites']) {
    fs.mkdirSync(path.join(tiles, folder), { recursive: true });
    fs.writeFileSync(path.join(tiles, folder, '.gitkeep'), '');
  }
});

afterEach(() => {
  fs.chmodSync(path.join(tiles, 'mbtiles'), 0o755);
  fs.rmSync(work, { recursive: true, force: true });
});

const at = (file: string) => path.join(tiles, 'mbtiles', file);

function sql(file: string, statements: string) {
  const db = new Database(at(file));
  db.exec(statements);
  db.close();
}

const MBTILES = `
  create table metadata (name text, value text);
  create table tiles (zoom_level int, tile_column int, tile_row int, tile_data blob);
  insert into tiles values (0, 0, 0, x'00');`;

function style(name: string, content: object = {}) {
  fs.mkdirSync(path.join(tiles, 'styles', name), { recursive: true });
  fs.writeFileSync(
    path.join(tiles, 'styles', name, 'style.json'),
    JSON.stringify({ version: 8, sources: {}, layers: [], ...content })
  );
}

const source = (map: string) => ({
  sources: { s: { type: 'vector', url: `mbtiles://{${map}}` } },
});

function start(operator: { data?: object; styles?: object } = {}) {
  const config = path.join(work, 'config.json');
  const out = path.join(work, 'out.json');
  fs.writeFileSync(
    config,
    JSON.stringify({
      options: {
        // Relative, as tileserver reads it: from the config's own folder.
        paths: {
          root: 'tiles',
          mbtiles: 'mbtiles',
          styles: 'styles',
          fonts: 'fonts',
          sprites: 'sprites',
        },
        maxzoom: 16,
      },
      ...operator,
    })
  );
  const log = execFileSync(process.execPath, [script, config, out], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { log, ...JSON.parse(fs.readFileSync(out, 'utf8')) };
}

describe('field-kit map listing', () => {
  it('keeps the operator entries unchanged and adds the new maps', () => {
    for (const name of ['base', 'mine', 'new']) sql(`${name}.mbtiles`, MBTILES);
    style('custom');
    style('shared');
    style('taken');
    style('added', source('new'));
    const data = {
      aliased: { mbtiles: 'base.mbtiles' },
      mine: { mbtiles: 'elsewhere.mbtiles' },
    };
    const styles = {
      custom: { style: 'custom/style.json', serve_rendered: true },
      renamed: { style: 'shared/style.json' },
      taken: { style: 'elsewhere.json' },
    };

    const result = start({ data, styles });

    expect(result.data).toEqual({ ...data, new: { mbtiles: 'new.mbtiles' } });
    expect(result.styles).toEqual({
      ...styles,
      added: { style: 'added/style.json', serve_rendered: false },
    });
    expect(result.options.maxzoom).toBe(16);
    expect(result.options.paths.root).toBe(tiles);
    expect(result.log).toContain(
      'skipped mbtiles/mine.mbtiles: the config already has data of this name'
    );
    expect(result.log).toContain(
      'skipped styles/taken: the config already has a style of this name'
    );
  });

  it('skips bad and reserved names and files that are not MBTiles', () => {
    for (const name of ['has space', 'constructor', '__proto__']) {
      sql(`${name}.mbtiles`, MBTILES);
    }
    sql('upper.MBTILES', MBTILES);
    sql(
      'other.mbtiles',
      'create table tiles (id int); insert into tiles values (1)'
    );
    sql(
      'columns.mbtiles',
      'create table metadata (name text, value text); create table tiles (id int)'
    );
    sql('nometadata.mbtiles', MBTILES + 'drop table metadata;');
    sql('empty.mbtiles', MBTILES + 'delete from tiles;');
    fs.writeFileSync(at('broken.mbtiles'), 'not a database'.repeat(100));
    sql('short.mbtiles', MBTILES);
    sql('short.mbtiles', 'insert into tiles values (1, 0, 0, zeroblob(20000))');
    fs.truncateSync(
      at('short.mbtiles'),
      fs.statSync(at('short.mbtiles')).size - 4096
    );

    const result = start();

    expect(result.data).toEqual({});
    for (const [file, reason] of [
      ['has space.mbtiles', 'rename it'],
      ['constructor.mbtiles', 'that name is reserved'],
      ['__proto__.mbtiles', 'that name is reserved'],
      ['upper.MBTILES', 'only files ending in .mbtiles'],
      ['other.mbtiles', 'no such table: metadata'],
      ['columns.mbtiles', 'no such column: zoom_level'],
      ['nometadata.mbtiles', 'no such table: metadata'],
      ['empty.mbtiles', 'holds no tiles'],
      ['broken.mbtiles', 'not a usable MBTiles file'],
      ['short.mbtiles', 'database disk image is malformed'],
    ]) {
      expect(result.log).toMatch(
        new RegExp(`skipped mbtiles/${file}: .*${reason}`)
      );
    }
  });

  // Root reads and writes whatever the permissions say.
  it.skipIf(root)('skips an unreadable file and a WAL file', () => {
    sql('secret.mbtiles', MBTILES);
    sql('wal.mbtiles', 'pragma journal_mode = wal;' + MBTILES);
    fs.chmodSync(at('secret.mbtiles'), 0);
    // As on the kit, where tiles/ is mounted read-only.
    fs.chmodSync(path.join(tiles, 'mbtiles'), 0o555);

    const result = start();

    expect(result.data).toEqual({});
    expect(result.log).toMatch(/skipped mbtiles\/secret\.mbtiles: EACCES/);
    expect(result.log).toContain(
      'skipped mbtiles/wal.mbtiles: in SQLite WAL mode'
    );
  });

  it('skips a style whose map is missing', () => {
    style('orphan', source('gone'));

    const result = start();

    expect(result.styles).toEqual({});
    expect(result.log).toContain(
      'skipped styles/orphan: its map "gone" is not served'
    );
  });

  it('serves a style that names internet addresses, with a warning', () => {
    style('remote', {
      sources: {
        s: { type: 'raster', tiles: ['https://example.test/{z}.png'] },
      },
      sprite: [{ id: 'a', url: 'http://example.test/sprite' }],
      glyphs: 'https://example.test/{fontstack}/{range}.pbf',
    });
    style('linked', { sources: { s: { url: 'https://example.test/t.json' } } });
    style('local', { sprite: 'local', glyphs: '{fontstack}/{range}.pbf' });
    style('mapbox', { sources: { s: { url: 'mapbox://example.tiles' } } });
    style('pmtiles', {
      sources: { s: { url: 'pmtiles://https://example.test/a.pmtiles' } },
    });

    const result = start();

    expect(Object.keys(result.styles)).toEqual([
      'linked',
      'local',
      'mapbox',
      'pmtiles',
      'remote',
    ]);
    expect(result.log).toContain('warning styles/mapbox: sources use');
    expect(result.log).toContain('warning styles/pmtiles: sources use');
    expect(result.log).toContain(
      'warning styles/remote: sources, sprite, glyphs use an internet address'
    );
    expect(result.log).toContain('warning styles/linked: sources use');
    expect(result.log).not.toContain('warning styles/local');
    expect(result.log).not.toContain('example.test');
  });
});
