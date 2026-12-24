/**
 * CORS preflight of the Explore client (#430). Its HTTP layer adds
 * "Axios: application/json" to every request, so a browser on another origin
 * preflights even a plain GET.
 */
import { describe, it, expect, afterAll } from 'vitest';
import Sqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createHonoApp } from '../../src/hono-app.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';

const ALLOWED = 'https://explore.example.test';
const sqlite = new Sqlite(':memory:');
const app = createHonoApp({
  repository: new HonoFoundationRepository(drizzle(sqlite)),
  storage: { read: async () => null },
  corsOrigins: [ALLOWED],
});

const preflight = (origin: string) =>
  app.request('https://api.example.test/explore/communities', {
    method: 'OPTIONS',
    headers: {
      origin,
      'access-control-request-method': 'GET',
      // As a browser sends it: lower case.
      'access-control-request-headers': 'axios',
    },
  });

afterAll(() => {
  sqlite.close();
});

describe('Explore client preflight', () => {
  it('accepts the client headers from an allowed origin', async () => {
    const response = await preflight(ALLOWED);
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe(ALLOWED);
    const headers = (response.headers.get('access-control-allow-headers') ?? '')
      .toLowerCase()
      .split(',');
    expect(headers).toContain('axios');
  });

  it('gives an unknown origin no Access-Control-Allow-Origin', async () => {
    const response = await preflight('https://other.example.test');
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });
});
