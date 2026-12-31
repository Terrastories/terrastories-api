/**
 * Field-kit HTTPS from a device-local CA (SPEC-V2 §7, GAP-09) and the SQLite
 * default. Runs the real generator script with the host openssl.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');

describe('field-kit device-local CA', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'field-kit-tls-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const at = (name: string) => join(root, name);
  const generate = (env: Record<string, string>) =>
    spawnSync('sh', ['config/field-kit-tls/generate.sh'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH!,
        CA_DIR: at('ca'),
        TLS_DIR: at('tls'),
        ...env,
      },
    });
  const openssl = (...args: string[]) =>
    spawnSync('openssl', args, { encoding: 'utf8' });

  it('creates 0600 keys, a verifiable certificate and an HTTPS-only listener', () => {
    const run = generate({
      HONO_PUBLIC_ORIGIN: 'https://192.168.4.1',
      FIELD_KIT_TLS_HOSTS: 'kit.local',
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout + run.stderr).not.toContain('PRIVATE KEY');
    for (const key of ['ca/ca.key', 'tls/server.key'])
      expect(statSync(at(key)).mode & 0o777, key).toBe(0o600);
    const verify = openssl(
      'verify',
      '-purpose',
      'sslserver',
      '-CAfile',
      at('tls/ca.crt'),
      '-verify_ip',
      '192.168.4.1',
      at('tls/server.crt')
    );
    expect(verify.status, verify.stderr).toBe(0);
  });

  it('keeps the CA and certificate across restarts, reissuing only for new hosts', () => {
    const env = {
      HONO_PUBLIC_ORIGIN: 'https://192.168.4.1',
      FIELD_KIT_TLS_HOSTS: 'kit.local',
    };
    expect(generate(env).status).toBe(0);
    const ca = readFileSync(at('tls/ca.crt'), 'utf8');
    const leaf = readFileSync(at('tls/server.crt'), 'utf8');
    expect(generate(env).status).toBe(0);
    expect(readFileSync(at('tls/server.crt'), 'utf8')).toBe(leaf);

    expect(
      generate({ HONO_PUBLIC_ORIGIN: 'https://[fd00::1]:443' }).status
    ).toBe(0);
    expect(readFileSync(at('tls/ca.crt'), 'utf8')).toBe(ca);
    expect(readFileSync(at('tls/server.crt'), 'utf8')).not.toBe(leaf);
    expect(readFileSync(at('tls/server.san'), 'utf8')).toContain('IP:fd00::1');
  });

  it('serves plain HTTP only on the explicit opt-in', () => {
    const conf = () => ({
      listen: readFileSync(at('tls/http-listen.conf'), 'utf8'),
      redirect: readFileSync(at('tls/http-redirect.conf'), 'utf8'),
    });
    expect(generate({ HONO_PUBLIC_ORIGIN: 'https://192.168.4.1' }).status).toBe(
      0
    );
    expect(conf().listen).not.toContain('listen 80');
    expect(conf().redirect).toContain('return 301 https://');

    expect(
      generate({
        HONO_PUBLIC_ORIGIN: 'http://192.168.4.1',
        HONO_ALLOW_PLAIN_HTTP: 'true',
      }).status
    ).toBe(0);
    expect(conf().listen.trim()).toBe('listen 80;');
    expect(conf().redirect).not.toContain('server {');
  });

  it('keeps a non-default HTTPS port in the port 80 redirect', () => {
    const redirect = (origin: string) => {
      const run = generate({ HONO_PUBLIC_ORIGIN: origin });
      expect(run.status, run.stderr).toBe(0);
      return readFileSync(at('tls/http-redirect.conf'), 'utf8').match(
        /return 301 (.*);/
      )![1];
    };
    for (const origin of ['https://kit.local', 'https://[fd00::1]:443'])
      expect(redirect(origin)).toBe('https://$host$request_uri');
    for (const origin of ['https://kit.local:8443', 'https://[fd00::1]:8443/'])
      expect(redirect(origin)).toBe('https://$host:8443$request_uri');
    expect(
      generate({ HONO_PUBLIC_ORIGIN: 'https://kit.local:8x' }).status
    ).not.toBe(0);
  });

  it('publishes 443 unless the operator sets another host port', () => {
    expect(read('docker-compose.field-kit.yml')).toContain(
      "- '${FIELD_KIT_HTTPS_PORT:-443}:443'"
    );
  });

  it('rejects a half-made plain-HTTP choice', () => {
    for (const env of [
      {
        HONO_PUBLIC_ORIGIN: 'https://192.168.4.1',
        HONO_ALLOW_PLAIN_HTTP: 'true',
      },
      { HONO_PUBLIC_ORIGIN: 'http://192.168.4.1' },
    ])
      expect(generate(env).status, JSON.stringify(env)).not.toBe(0);
  });

  it('refuses a wrong clock instead of replacing good certificates', () => {
    const env = { HONO_PUBLIC_ORIGIN: 'https://clock.local' };
    expect(generate(env).status).toBe(0);
    const leaf = readFileSync(at('tls/server.crt'), 'utf8');
    const now = Math.floor(Date.now() / 1000);
    const year = 365 * 86400;
    // Unset RTC, a clock behind the last issue, and a clock past the CA.
    for (const [clock, message] of [
      [0, 'clock is behind'],
      [now - 30 * 86400, 'clock is behind'],
      [now + 20 * year, 'expired or not yet valid'],
    ] as const) {
      const run = generate({ ...env, FIELD_KIT_NOW: String(clock) });
      expect(run.status, String(clock)).not.toBe(0);
      expect(run.stderr).toContain(message);
      expect(readFileSync(at('tls/server.crt'), 'utf8')).toBe(leaf);
    }
  });

  it('recovers from a future-dated issue without replacing the CA', () => {
    const env = { HONO_PUBLIC_ORIGIN: 'https://kit.local' };
    expect(generate(env).status).toBe(0);
    const ca = readFileSync(at('tls/ca.crt'), 'utf8');
    const future = Math.floor(Date.now() / 1000) + 2 * 365 * 86400;
    expect(
      generate({
        HONO_PUBLIC_ORIGIN: 'https://other.local',
        FIELD_KIT_NOW: String(future),
      }).status
    ).toBe(0);

    const blocked = generate(env);
    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr).toContain(
      new Date(future * 1000).toISOString().slice(0, 10)
    );

    rmSync(at('ca/last-issued'));
    const run = generate(env);
    expect(run.status, run.stderr).toBe(0);
    expect(readFileSync(at('tls/ca.crt'), 'utf8')).toBe(ca);
  });

  it('reissues a certificate that is not valid yet after a fast clock', () => {
    const env = { HONO_PUBLIC_ORIGIN: 'https://kit.local' };
    expect(generate(env).status).toBe(0);
    // Under 30 days fast, so the renewal look-ahead alone would keep it.
    const fast = Math.floor(Date.now() / 1000) + 10 * 86400;
    rmSync(at('tls/server.crt'));
    expect(generate({ ...env, FIELD_KIT_NOW: String(fast) }).status).toBe(0);
    rmSync(at('ca/last-issued'));
    const run = generate(env);
    expect(run.status, run.stderr).toBe(0);
    const verify = openssl(
      'verify',
      '-CAfile',
      at('tls/ca.crt'),
      at('tls/server.crt')
    );
    expect(verify.status, verify.stderr).toBe(0);
  });

  it('backdates certificates by a day', () => {
    expect(generate({ HONO_PUBLIC_ORIGIN: 'https://kit.local' }).status).toBe(
      0
    );
    const start = openssl(
      'x509',
      '-startdate',
      '-noout',
      '-in',
      at('tls/server.crt')
    ).stdout.split('=')[1]!;
    expect(Date.now() - Date.parse(start)).toBeGreaterThan(23 * 3600_000);
  });

  it('replaces a key that does not match the certificate', () => {
    const env = { HONO_PUBLIC_ORIGIN: 'https://kit.local' };
    expect(generate(env).status).toBe(0);
    copyFileSync(at('ca/ca.key'), at('tls/server.key'));
    expect(generate(env).status).toBe(0);
    const pub = openssl('pkey', '-in', at('tls/server.key'), '-pubout');
    const cert = openssl(
      'x509',
      '-pubkey',
      '-noout',
      '-in',
      at('tls/server.crt')
    );
    expect(pub.stdout).toBe(cert.stdout);
  });

  it('accepts bracketed IPv6 hosts and refuses ports and underscores', () => {
    const env = { HONO_PUBLIC_ORIGIN: 'https://kit.local' };
    expect(generate({ ...env, FIELD_KIT_TLS_HOSTS: '[fd00::2]' }).status).toBe(
      0
    );
    expect(readFileSync(at('tls/server.san'), 'utf8')).toContain('IP:fd00::2');
    for (const hosts of ['kit.local:8443', 'field_kit'])
      expect(
        generate({ ...env, FIELD_KIT_TLS_HOSTS: hosts }).status,
        hosts
      ).not.toBe(0);
  });

  it('refuses host names that could inject certificate configuration', () => {
    const run = generate({
      HONO_PUBLIC_ORIGIN: 'https://kit.local',
      FIELD_KIT_TLS_HOSTS: 'a$(id)',
    });
    expect(run.status).not.toBe(0);
  });

  it('defaults compose to SQLite and HTTPS, with the CA key kept from other services', () => {
    const compose = read('docker-compose.field-kit.yml');
    expect(compose).toContain('depends_on: !reset []');
    expect(compose).toContain("profiles: ['postgres']");
    expect(compose).toContain('${HONO_ALLOW_PLAIN_HTTP:-false}');
    expect(compose).not.toContain('HONO_ALLOW_PLAIN_HTTP:-true');
    const service = (name: string) =>
      compose.match(new RegExp(`\n  ${name}:\n(?:(?: {4}.*)?\n)+`))![0];
    expect(service('tls-init')).toContain('field_kit_ca:/ca');
    for (const name of ['api', 'nginx', 'field-backup', 'tileserver'])
      expect(service(name), name).not.toContain('field_kit_ca');
    expect(service('tls-init')).toContain('image: terrastories-api:field-kit');
  });

  it.each(['nginx.conf', 'nginx.field-kit.conf'])(
    '%s proxies the Explore adapter with a rate limit and no /api alias',
    (file) => {
      const nginx = read(`config/nginx/${file}`);
      const explore = nginx.match(/location \/explore\/ \{[^}]*\}/)![0];
      expect(explore).toContain('proxy_pass http://api;');
      expect(explore).toContain('limit_req zone=api');
      expect(nginx).not.toMatch(/location[^{]*\/api\b/);
    }
  );
});
