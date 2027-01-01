/**
 * Local start of the QA prototype page, on 127.0.0.1 only.
 *
 *   npm run qa:prototype
 *     The synthetic API (an in-memory database that dies with the process)
 *     and the page, on one address. It prints the address and the accounts
 *     of the four roles: their passwords are made for this one run.
 *   npm run qa:prototype -- --api http://127.0.0.1:3311
 *     Only the page, in front of a V2 that already runs. A small proxy puts
 *     the API behind the address of the page, so its session cookie works.
 */
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { Readable } from 'node:stream';
import { startLocalApp } from '../scripts/walkthrough/local-app.js';
import { withSite } from './site.js';
import { seedSynthetic, type Synthetic } from './synthetic.js';

const HELP = `Start the QA page on 127.0.0.1.
  npm run qa:prototype                               the synthetic API and the page
  npm run qa:prototype -- --api http://127.0.0.1:3311  only the page, in front of a V2 that runs`;

const args = process.argv.slice(2);
const api = args.includes('--api') ? args[args.indexOf('--api') + 1] : '';

if (args.some((arg) => arg === '--help' || arg === '-h')) {
  console.log(HELP);
  process.exit(0);
}
if (args.includes('--api') && !/^https?:\/\/\S+$/.test(api ?? '')) {
  console.log(`--api needs the address of a V2 that runs.\n\n${HELP}`);
  process.exit(2);
}

// ---- only the page, in front of a V2 that already runs ---------------------

/** The headers that stay between a browser and its own server. */
const HOP =
  /^(connection|keep-alive|proxy-|te|trailer|transfer-encoding|upgrade)/i;
/** A request whose body is a stream: fetch asks `duplex` for it. */
type Streaming = RequestInit & { duplex: 'half' };

/** One server: the page from public/, and each call of the API passed on to `target`. */
async function proxyTo(target: URL): Promise<Server> {
  const site = withSite((request) => {
    const { pathname, search } = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.set('host', target.host);
    // The API compares Origin with its own address.
    if (headers.has('origin')) headers.set('origin', target.origin);
    const init: Streaming = {
      method: request.method,
      headers,
      body: request.body ?? undefined,
      redirect: 'manual',
      duplex: 'half',
    };
    return fetch(new URL(pathname + search, target), init);
  });
  return createServer((incoming, outgoing) => {
    void (async () => {
      try {
        const address = `http://${incoming.headers.host ?? '127.0.0.1'}${incoming.url ?? '/'}`;
        const init: RequestInit = {
          method: incoming.method,
          headers: incoming.headers as Record<string, string>,
        };
        const streamed: Streaming = {
          ...init,
          body: Readable.toWeb(incoming) as ReadableStream,
          duplex: 'half',
        };
        const request = new Request(
          address,
          incoming.method === 'GET' || incoming.method === 'HEAD'
            ? init
            : streamed
        );
        const answer = await site(request);
        const headers: Record<string, string | string[]> = {};
        answer.headers.forEach((value, name) => {
          if (name === 'set-cookie')
            headers[name] = answer.headers.getSetCookie();
          else if (name !== 'content-length' && name !== 'content-encoding')
            headers[name] = value;
        });
        for (const name of Object.keys(headers))
          if (HOP.test(name)) delete headers[name];
        outgoing.writeHead(answer.status, headers);
        if (answer.body) {
          const body = Readable.fromWeb(
            answer.body as import('node:stream/web').ReadableStream
          );
          body.on('error', () => outgoing.destroy());
          body.pipe(outgoing);
        } else outgoing.end();
      } catch {
        outgoing.writeHead(502).end('The API gave no answer.');
      }
    })();
  });
}

// ---- start -----------------------------------------------------------------

let close: () => Promise<void> = async () => {};

for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => {
    void close().then(() => process.exit(0));
  });

async function main(): Promise<void> {
  if (api) {
    const server = await proxyTo(new URL(api));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Could not listen on 127.0.0.1');
    close = () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    console.log(
      `The page: http://127.0.0.1:${address.port}/ (in front of ${api})`
    );
    console.log('Sign in with an account of that V2. Ctrl+C stops it.');
    return;
  }

  const app = await startLocalApp({
    seedExtra: seedSynthetic,
    wrapFetch: withSite,
  });
  const synthetic = app.extra as Synthetic;
  close = () => app.close();
  console.log(`The page and the synthetic API: ${app.baseUrl}/`);
  console.log(
    'The community is synthetic and empty of real content. Everything'
  );
  console.log('made in the page is gone when this stops (Ctrl+C).');
  console.log('');
  console.log('Sign in as (passwords made for this run, kept nowhere):');
  const rows: Array<[string, string, string, string]> = [
    [
      'viewer',
      synthetic.accounts.viewer.identifier,
      synthetic.accounts.viewer.password,
      '',
    ],
    [
      'member',
      synthetic.accounts.member.identifier,
      synthetic.accounts.member.password,
      '',
    ],
    [
      'editor',
      synthetic.accounts.editor.identifier,
      synthetic.accounts.editor.password,
      '',
    ],
    [
      'admin',
      app.admin.identifier,
      app.admin.password,
      'an old V1 password; recovery codes are asked first',
    ],
  ];
  for (const [role, name, password, note] of rows)
    console.log(
      `  ${role.padEnd(7)} ${name.padEnd(14)} ${password}  ${note}`.trimEnd()
    );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  void close().then(() => process.exit(1));
});
