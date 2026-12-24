/**
 * Fetches the pinned public client, builds it against a given API base and
 * serves the built files. The client source is never edited.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize, sep } from 'node:path';

export interface ClientPin {
  repository: string;
  commit: string;
}

/** A shell VITE_* value (a real map token, say) must not reach the build. */
function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('VITE_'))
  );
  return { ...env, ...extra };
}

export function buildClient(
  pin: ClientPin,
  apiBase: string
): { directory: string; dist: string } {
  const directory =
    process.env.EXPLORE_E2E_CLIENT_DIR ??
    join(tmpdir(), `explore-e2e-client-${pin.commit.slice(0, 12)}`);
  const run = (command: string, args: string[], env = cleanEnv({})) =>
    execFileSync(command, args, {
      cwd: directory,
      env,
      stdio: ['ignore', 'pipe', 'inherit'],
    }).toString();

  if (!existsSync(join(directory, '.git'))) {
    execFileSync('git', ['init', '--quiet', directory], { stdio: 'inherit' });
    run('git', ['remote', 'add', 'origin', pin.repository]);
    run('git', ['fetch', '--quiet', '--depth', '1', 'origin', pin.commit]);
    run('git', ['checkout', '--quiet', '--detach', 'FETCH_HEAD']);
  }
  const head = run('git', ['rev-parse', 'HEAD']).trim();
  if (head !== pin.commit)
    throw new Error(`${directory} is at ${head}, expected ${pin.commit}`);
  if (run('git', ['status', '--porcelain', '--untracked-files=no']).trim())
    throw new Error(`${directory} has local changes; the client is not edited`);

  // .package-lock.json is written only when an install finished.
  if (!existsSync(join(directory, 'node_modules', '.package-lock.json')))
    run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund']);
  try {
    run(
      'npx',
      ['--no-install', 'vite', 'build'],
      cleanEnv({
        VITE_API_BASE: apiBase,
        // Not a real key: every map request is stubbed by the test.
        VITE_PROTOMAPS_API_KEY: 'e2e-stub',
      })
    );
  } catch (error) {
    const output = (error as { stdout?: Buffer }).stdout?.toString() ?? '';
    throw new Error(`client build failed:\n${output.slice(-4000)}`);
  }
  return { directory, dist: join(directory, 'dist') };
}

const TYPES: Record<string, string> = {
  '.css': 'text/css',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
};

/** Static files with the single-page-app fallback to index.html. */
export async function serveDirectory(
  root: string,
  port: number
): Promise<Server> {
  const server = createServer((request, response) => {
    void (async () => {
      const path = decodeURIComponent(
        new URL(request.url ?? '/', 'http://localhost').pathname
      );
      let file = normalize(join(root, path));
      if (!file.startsWith(root + sep) || !extname(file))
        file = join(root, 'index.html');
      try {
        const body = await readFile(file);
        response.writeHead(200, {
          'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
        });
        response.end(body);
      } catch {
        response.writeHead(404).end();
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, 'localhost', () => resolve());
  });
  return server;
}
