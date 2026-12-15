import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  isMountedStatus,
  parseRegistry,
  readRegistry,
  routeKey,
} from '../../scripts/openapi/registry.js';
import { mountedRouteKeys } from '../../scripts/openapi/route-table.js';
import {
  OPENAPI_PATH,
  renderOpenApiDocument,
} from '../../scripts/openapi/generate.js';

/**
 * #148 contract governance. Changing a mounted V2 route means updating
 * docs/V2-ROUTE-REGISTRY.md and regenerating docs/openapi/v2.json
 * (npm run openapi:generate) in the same PR; see "Contract change policy" in
 * the registry.
 */
describe('V2 route registry drift', () => {
  it('parses the registry tables', () => {
    const rows = parseRegistry(
      [
        '| Method | Path | Purpose | Who | Tenant | SPEC | Status |',
        '| --- | --- | --- | --- | --- | --- | --- |',
        '| `GET` | `/v2/x/:id` | a \\| b | Anyone | none | §1 | `on main` |',
      ].join('\n')
    );
    expect(rows).toEqual([
      {
        method: 'GET',
        path: '/v2/x/:id',
        purpose: 'a | b',
        who: 'Anyone',
        status: '`on main`',
      },
    ]);
    expect(isMountedStatus('`deferred per Appendix A`')).toBe(false);
    expect(isMountedStatus('optional adapter (§7)')).toBe(false);
    expect(isMountedStatus('`on main` (#286)')).toBe(true);
  });

  it('mounts exactly the routes the registry lists', () => {
    const documented = readRegistry()
      .filter((row) => isMountedStatus(row.status))
      .map((row) => routeKey(row.method, row.path));
    expect(new Set(documented).size).toBe(documented.length);
    const mounted = mountedRouteKeys();
    expect(
      mounted.filter((key) => !documented.includes(key)),
      'mounted but missing from docs/V2-ROUTE-REGISTRY.md'
    ).toEqual([]);
    expect(
      documented.filter((key) => !mounted.includes(key)),
      'listed in docs/V2-ROUTE-REGISTRY.md but not mounted'
    ).toEqual([]);
  });
});

describe('V2 OpenAPI document', () => {
  it('is up to date with the registry, routes and schemas', async () => {
    const generated = await renderOpenApiDocument();
    expect(
      readFileSync(OPENAPI_PATH, 'utf8') === generated,
      `${OPENAPI_PATH} is stale; run npm run openapi:generate`
    ).toBe(true);
  });

  it('documents method, path, auth and status codes for every route', () => {
    const doc = JSON.parse(readFileSync(OPENAPI_PATH, 'utf8')) as {
      openapi: string;
      paths: Record<
        string,
        Record<
          string,
          { security: unknown[]; responses: Record<string, unknown> }
        >
      >;
    };
    expect(doc.openapi).toBe('3.1.0');
    const operations = Object.entries(doc.paths).flatMap(([path, methods]) =>
      Object.entries(methods).map(([method, op]) => ({ path, method, op }))
    );
    expect(operations.length).toBe(mountedRouteKeys().length);
    for (const { path, method, op } of operations) {
      expect(Array.isArray(op.security), `${method} ${path} security`).toBe(
        true
      );
      expect(
        Object.keys(op.responses).length,
        `${method} ${path} responses`
      ).toBeGreaterThan(0);
    }
    const me = doc.paths['/v2/auth/me']?.get;
    expect(me?.security).toEqual([{ cookieAuth: [] }]);
    expect(doc.paths['/v2/public/communities']?.get?.security).toEqual([]);
  });

  // #148 S3 ratchet: every 2xx JSON operation must document a response
  // schema. The only exemptions are bodyless 204s and binary downloads
  // (media bytes, and the export zip/manifest download whose payload is
  // bytes by content negotiation); a future JSON route without a mapped
  // schema in scripts/openapi/schema-map.ts fails here instead of
  // silently widening the undocumented surface again.
  it('every 2xx JSON operation documents a response schema', () => {
    const allowlisted = new Set([
      // 204 No Content: documented with no body by design.
      'DELETE /v2/admin/communities/{id} 204',
      'DELETE /v2/attachments/{id} 204',
      'POST /v2/auth/logout 204',
      'POST /v2/auth/revoke 204',
      'DELETE /v2/media/uploads/{id} 204',
      'DELETE /v2/media/{id} 204',
      'DELETE /v2/places/{id} 204',
      'DELETE /v2/speakers/{id} 204',
      'DELETE /v2/stories/{id} 204',
      'DELETE /v2/stories/{id}/external-links/{linkId} 204',
      'POST /v2/users/{id}/password-reset 204',
      'DELETE /v2/users/{id}/sessions/{handle} 204',
      // Binary payloads: bytes keyed `*/*`, or the negotiated zip download.
      'GET /explore/media/{fileId} 200',
      'GET /explore/media/{fileId} 206',
      'GET /v2/media/{id} 200',
      'GET /v2/media/{id} 206',
      'GET /v2/public/communities/{slug}/media/{fileId} 200',
      'GET /v2/public/communities/{slug}/media/{fileId} 206',
      'GET /v2/community/export/download/{token} 200',
      'GET /v2/community/export/download/{token} 206',
    ]);
    const doc = JSON.parse(readFileSync(OPENAPI_PATH, 'utf8')) as {
      paths: Record<
        string,
        Record<
          string,
          {
            responses: Record<
              string,
              {
                content?: Record<string, { schema?: unknown }>;
              }
            >;
          }
        >
      >;
    };
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const [path, methods] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        for (const [code, response] of Object.entries(op.responses)) {
          if (Number(code) < 200 || Number(code) >= 300) continue;
          const label = `${method.toUpperCase()} ${path} ${code}`;
          seen.add(label);
          if (allowlisted.has(label)) {
            // An exemption must stay honest: 204s carry no content, and a
            // binary exemption must really serve bytes, so neither can be
            // used to hide a JSON operation that lost its schema.
            if (code === '204') {
              expect(response.content, label).toBeUndefined();
            } else {
              const mediaTypes = Object.keys(response.content ?? {});
              expect(
                mediaTypes.some(
                  (type) => type === '*/*' || type === 'application/zip'
                ),
                `${label} is allowlisted as binary but serves no binary media type`
              ).toBe(true);
              for (const entry of Object.values(response.content ?? {}))
                expect(entry.schema, label).toBeDefined();
            }
            continue;
          }
          if (!response.content?.['application/json']?.schema)
            missing.push(label);
        }
      }
    }
    expect(missing, '2xx JSON operations without a response schema').toEqual(
      []
    );
    expect(
      [...allowlisted].filter((label) => !seen.has(label)),
      'stale binary/204 allowlist entries (route or status removed?)'
    ).toEqual([]);
  });
});
