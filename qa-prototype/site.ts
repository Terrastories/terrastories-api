/**
 * The page of the QA prototype as a server answers it: the files of public/
 * with the headers of public/_headers (the same ones a Worker sends), and the
 * API for everything else. `npm run qa:prototype` and the page test use it.
 */
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RequestHandler } from '../src/hono-app.js';

const root = fileURLToPath(new URL('./public/', import.meta.url));
/** `root` with its separator, so a folder whose name starts the same is out. */
const home = root.endsWith(sep) ? root : root + sep;
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
};
/** The paths the API answers; every other path is a file of the page. */
const API = /^\/(?:v2|explore)\/|^\/(?:health|ready)$/;

interface Rule {
  holds: (path: string) => boolean;
  headers: Record<string, string>;
}

let rules: Promise<Rule[]> | undefined;

/** The rules of _headers: `/*` holds for every path, another line only for its own path. */
const headerRules = () =>
  (rules ??= readFile(join(root, '_headers'), 'utf8').then((text) => {
    const all: Rule[] = [];
    for (const line of text.split('\n')) {
      if (/^\s*#/.test(line) || !line.trim()) continue;
      if (/^\s/.test(line)) {
        const colon = line.indexOf(':');
        all.at(-1)!.headers[line.slice(0, colon).trim()] = line
          .slice(colon + 1)
          .trim();
      } else {
        const pattern = line.trim();
        all.push({
          holds: (path) => pattern === '/*' || pattern === path,
          headers: {},
        });
      }
    }
    return all;
  }));

async function file(path: string, target: string): Promise<Response> {
  const served = extname(target) ? target : join(root, 'index.html');
  let body: Buffer;
  try {
    body = await readFile(served);
  } catch {
    return new Response('Not found', { status: 404 });
  }
  const headers: Record<string, string> = {
    'Content-Type': TYPES[extname(served)] ?? 'application/octet-stream',
  };
  for (const rule of await headerRules())
    if (rule.holds(path)) Object.assign(headers, rule.headers);
  return new Response(new Uint8Array(body), { headers });
}

/** Around the API: a file of the page where the address is not one of the API. */
export const withSite =
  (next: RequestHandler): RequestHandler =>
  async (request) => {
    const path = new URL(request.url).pathname;
    if (API.test(path)) return next(request);
    let target: string;
    try {
      target = normalize(join(root, decodeURIComponent(path)));
    } catch {
      return new Response('Bad request', { status: 400 });
    }
    return target.startsWith(home) // a path that climbs out of the folder is refused
      ? file(path, target)
      : new Response('Forbidden', { status: 403 });
  };
