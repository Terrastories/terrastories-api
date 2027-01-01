// Lists the maps found in ./tiles in tileserver's config, each time the
// field-kit tileserver starts. Usage: field-kit-start.mjs <config> <out>
//
// tileserver serves only what its config names: it does not scan the folders
// when it has a config. Without one it serves a single file, and downloads
// sample data when it finds none.
//
// Names: mbtiles/<name>.mbtiles is data <name>; styles/<name>/style.json is
// style <name>. An entry already in <config> is kept and wins.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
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

// Throws unless SQLite can read tiles from it, which it cannot when the copy is
// short.
function inspect(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!db.prepare('select 1 from tiles limit 1').get()) {
      throw new Error('holds no tiles');
    }
  } finally {
    db.close();
  }
}

function list(directory) {
  try {
    return readdirSync(directory).sort();
  } catch (error) {
    log(`cannot read ${directory}: ${error.message}`);
    return [];
  }
}

const named = Object.values(config.data).map((item) => item.mbtiles);
const found = [];
for (const file of list(folder('mbtiles'))) {
  if (!file.endsWith('.mbtiles') || file.startsWith('.')) continue;
  const name = file.slice(0, -'.mbtiles'.length);
  if (Object.hasOwn(config.data, name) || named.includes(file)) continue;
  try {
    if (!NAME.test(name)) {
      throw new Error('rename it using only letters, digits, - and _');
    }
    inspect(join(folder('mbtiles'), file));
    found.push(name);
  } catch (error) {
    log(`skipped mbtiles/${file}: ${error.message}`);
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
for (const name of list(folder('styles'))) {
  const file = join(folder('styles'), name, 'style.json');
  if (Object.hasOwn(config.styles, name) || !existsSync(file)) continue;
  try {
    if (!NAME.test(name)) {
      throw new Error('rename its folder using only letters, digits, - and _');
    }
    const style = JSON.parse(readFileSync(file, 'utf8'));
    if (!style?.sources || !Array.isArray(style.layers)) {
      throw new Error('not a map style');
    }
    for (const { url } of Object.values(style.sources)) {
      const id = /^mbtiles:\/\/\{?(.*?)\}?$/.exec(url)?.[1];
      if (id !== undefined && !sources.has(id)) {
        throw new Error(`its map "${id}" is not served`);
      }
    }
    config.styles[name] = { style: `${name}/style.json` };
    log(`style ${name}`);
  } catch (error) {
    log(`skipped styles/${name}: ${error.message}`);
  }
}

writeFileSync(target, JSON.stringify(config));
