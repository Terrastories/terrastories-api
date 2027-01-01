// Lists the maps found in ./tiles in tileserver's config, each time the
// field-kit tileserver starts. Usage: field-kit-start.mjs <config> <out>
//
// tileserver serves only what its config names: it does not scan the folders
// when it has a config. Without one it serves a single file, and downloads
// sample data when it finds none.
//
// Names: mbtiles/<name>.mbtiles is data <name>; styles/<name>/style.json is
// style <name>. An entry already in <config> is kept and wins.
//
// A listed style is not rendered into raster tiles: a few requests for those
// exceed the kit's memory limit and stop tileserver, and they need no sign-in.
// Clients draw the vector tiles. A style entry in <config> renders unless it
// says otherwise.
import {
  closeSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const NAME = /^[A-Za-z0-9_-]+$/;
const [source, target] = process.argv.slice(2);
const log = (message) => console.log(`field-kit maps: ${message}`);

const config = JSON.parse(readFileSync(source, 'utf8'));
config.data ??= {};
config.styles ??= {};
const paths = (config.options ??= {}).paths ?? {};
config.options.paths = paths;
// tileserver resolves a relative root against the config's folder, which is
// not where <out> goes.
paths.root = resolve(source, '..', paths.root ?? '');
const folder = (key) => resolve(paths.root, paths[key] ?? '');

// A WAL file keeps part of its data beside it and may not open read-only.
function isWal(file) {
  const header = Buffer.alloc(20);
  const handle = openSync(file, 'r');
  try {
    readSync(handle, header, 0, header.length, 0);
  } finally {
    closeSync(handle);
  }
  return (
    header.toString('latin1', 0, 15) === 'SQLite format 3' && header[18] === 2
  );
}

// Throws unless SQLite can read the MBTiles tables and a tile from it, which it
// cannot when the copy is short.
function inspect(file) {
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.prepare('select name, value from metadata limit 1').get();
      const tile = db.prepare(
        'select zoom_level, tile_column, tile_row, tile_data from tiles limit 1'
      );
      if (!tile.get()) throw new Error('holds no tiles');
    } finally {
      db.close();
    }
  } catch (error) {
    if (!isWal(file)) {
      throw new Error(`not a usable MBTiles file: ${error.message}`);
    }
    throw new Error(
      'in SQLite WAL mode; run PRAGMA journal_mode=DELETE on the original and copy it again'
    );
  }
}

// Dotfiles, .gitkeep among them, are left out without a word.
function list(directory) {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith('.'))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
  } catch (error) {
    log(`cannot read ${directory}: ${error.message}`);
    return [];
  }
}

const skip = (entry, reason) => log(`skipped ${entry}: ${reason}`);

// Refuses a name that is not plain, or that every JavaScript object already has:
// tileserver keys its maps and styles by name.
function checkName(name) {
  if (!NAME.test(name)) {
    throw new Error('rename it using only letters, digits, - and _');
  }
  if (name in {}) throw new Error('that name is reserved, rename it');
}

// The parts of a style that name an internet address.
function online(style) {
  const parts = {
    sources: Object.values(style.sources).flatMap((source) => [
      source.url,
      source.data,
      ...[source.tiles].flat(),
    ]),
    sprite: [style.sprite].flat().map((sprite) => sprite?.url ?? sprite),
    glyphs: [style.glyphs],
  };
  return Object.keys(parts).filter((part) =>
    parts[part].some((url) => /^(pmtiles:\/\/)?(https?|mapbox):/i.test(url))
  );
}

const folders = ['mbtiles', 'styles', 'fonts', 'sprites'].map(folder);
for (const { name } of list(paths.root)) {
  if (!folders.includes(join(paths.root, name))) {
    skip(name, 'maps go in mbtiles/, styles in styles/<name>/');
  }
}

const named = Object.values(config.data).map((item) => item.mbtiles);
const found = [];
for (const entry of list(folder('mbtiles'))) {
  const file = entry.name;
  if (named.includes(file)) continue;
  try {
    if (!file.endsWith('.mbtiles') || entry.isDirectory()) {
      throw new Error('only files ending in .mbtiles (lower case) are served');
    }
    const name = file.slice(0, -'.mbtiles'.length);
    checkName(name);
    if (Object.hasOwn(config.data, name)) {
      throw new Error('the config already has data of this name');
    }
    inspect(join(folder('mbtiles'), file));
    found.push(name);
  } catch (error) {
    skip(`mbtiles/${file}`, error.message);
  }
}
// tileserver's renderer also matches a source by part of a file name and takes
// the first hit, so "map" must come before "basemap".
for (const name of found.sort((a, b) => a.length - b.length)) {
  config.data[name] = { mbtiles: `${name}.mbtiles` };
  log(`data ${name}`);
}

const sources = new Set(
  Object.entries(config.data).flatMap(([id, item]) => [id, item.mbtiles])
);
const configured = Object.values(config.styles).map((item) => item.style);
for (const entry of list(folder('styles'))) {
  const name = entry.name;
  if (configured.includes(`${name}/style.json`) || configured.includes(name)) {
    continue;
  }
  try {
    if (entry.isFile()) {
      throw new Error('a style goes in styles/<name>/style.json');
    }
    checkName(name);
    if (Object.hasOwn(config.styles, name)) {
      throw new Error('the config already has a style of this name');
    }
    const style = JSON.parse(
      readFileSync(join(folder('styles'), name, 'style.json'), 'utf8')
    );
    if (!style?.sources || !Array.isArray(style.layers)) {
      throw new Error('not a map style');
    }
    for (const { url } of Object.values(style.sources)) {
      const id = /^mbtiles:\/\/\{?(.*?)\}?$/.exec(url)?.[1];
      if (id !== undefined && !sources.has(id)) {
        throw new Error(`its map "${id}" is not served`);
      }
    }
    config.styles[name] = {
      style: `${name}/style.json`,
      serve_rendered: false,
    };
    log(`style ${name}`);
    // Served all the same: what is on the kit still draws, and the address may
    // be the kit's own.
    const remote = online(style);
    if (remote.length) {
      log(
        `warning styles/${name}: ${remote.join(', ')} use an internet address, which does not load offline`
      );
    }
  } catch (error) {
    skip(`styles/${name}`, error.message);
  }
}

writeFileSync(target, JSON.stringify(config));
