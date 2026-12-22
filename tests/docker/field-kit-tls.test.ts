/**
 * Field-kit HTTPS from a device-local CA (SPEC-V2 §7, GAP-09) and the SQLite
 * default. Runs the real generator script with the host openssl.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');

describe('field-kit device-local CA', () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'field-kit-tls-'));
  });
  afterAll(() => {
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
    const ca = readFileSync(at('tls/ca.crt'), 'utf8');
    const leaf = readFileSync(at('tls/server.crt'), 'utf8');
    const env = {
      HONO_PUBLIC_ORIGIN: 'https://192.168.4.1',
      FIELD_KIT_TLS_HOSTS: 'kit.local',
    };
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
    // Declared once as a mount (tls-init) and once as a volume.
    expect(compose.match(/field_kit_ca:/g)).toHaveLength(2);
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
