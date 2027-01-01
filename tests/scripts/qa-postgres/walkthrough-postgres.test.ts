import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decidePostgresPersonaQa } from '../../../scripts/qa/qa-database.js';
import { startLocalApp } from '../../../scripts/walkthrough/local-app.js';
import { runWalkthrough } from '../../../scripts/walkthrough/run.js';
import { runRealUser } from '../../../scripts/walkthrough/real-user-run.js';
import {
  expectNothingPrivate,
  seedRealUser,
} from '../walkthrough/real-user-fixture.js';
import { expectAllMediaPlayed } from '../walkthrough/playback.js';
import { expectNoSecrets } from '../walkthrough/transcript-scan.js';

// Module scope, like the persona wrappers: only the dedicated gate
// (npm run qa:personas:postgres) runs this.
const decision = decidePostgresPersonaQa(
  process.env.QA_PERSONAS_POSTGRES,
  process.env.QA_POSTGRES_URL,
  process.env.ALLOW_POSTGRES_TEST_RESET
);

describe(
  decision.run
    ? 'persona walkthrough (PostgreSQL)'
    : `persona walkthrough (PostgreSQL) — skipped: ${decision.reason}`,
  () => {
    it.skipIf(!decision.run)(
      'walks every persona and covers every handoff row',
      async () => {
        if (decision.target.status !== 'ready')
          throw new Error(
            `qa:personas:postgres requires a PostgreSQL target: ${decision.target.reason}`
          );
        // CI names the folder so it can upload the transcripts
        const dir =
          process.env.WALKTHROUGH_OUT_DIR ??
          (await mkdtemp(join(tmpdir(), 'tsapi-walkthrough-pg-')));
        const app = await startLocalApp({ adminRecoveryCode: true });
        try {
          const result = await runWalkthrough(
            {
              baseUrl: app.baseUrl,
              community: app.community,
              adminIdentifier: app.admin.identifier,
              adminPassword: app.admin.password,
              superIdentifier: app.superAdmin.identifier,
              superPassword: app.superAdmin.password,
              bootstrapSecret: app.bootstrapSecret,
              setupFromBootstrap: false,
              allowDestructive: true,
              loginRealAdmin: true,
            },
            {
              persona: 'all',
              outDir: dir,
              quiet: true,
              authSpacingMs: 0,
            }
          );
          expect(
            result.walk.records
              .filter((r) => r.outcome === 'fail')
              .map((r) => `${r.label} ${r.text}: ${r.error}`)
          ).toEqual([]);
          expect(result.uncovered, 'handoff rows with no step').toEqual([]);
          expect(result.ok).toBe(true);
          expectAllMediaPlayed(result.walk.records);
          // the real admin streamed the migrated file through /v2/media/:id
          expect(
            result.walk.records.some(
              (r) =>
                r.outcome === 'pass' &&
                r.actor.startsWith('Real admin') &&
                /^\/v2\/media\/[0-9a-f-]{36}$/.test(r.path ?? '')
            )
          ).toBe(true);
        } finally {
          try {
            expectNoSecrets(dir, [
              app.admin.identifier,
              app.admin.password,
              app.superAdmin.password,
              app.bootstrapSecret,
            ]);
          } finally {
            await app.close();
          }
        }
      },
      540_000
    );

    it.skipIf(!decision.run)(
      'walks one real account (an admin) through PostgreSQL as a person would, and prints nothing private',
      async () => {
        if (decision.target.status !== 'ready')
          throw new Error(
            `qa:personas:postgres requires a PostgreSQL target: ${decision.target.reason}`
          );
        const app = await startLocalApp({
          adminRecoveryCode: true,
          seedExtra: (db, put, seeded) => seedRealUser(db, put, seeded),
        });
        const lines: string[] = [];
        try {
          const account = app.extra.accounts.admin;
          const run = await runRealUser({
            baseUrl: app.baseUrl,
            community: app.community,
            identifier: account.identifier,
            password: account.password,
            readOnly: false,
            onLine: (line) => lines.push(line),
          });
          const output = lines.join('\n');
          expect(run.exitCode, output).toBe(0);
          expect(run.failed).toBe(0);
          expect(output).toContain(
            'C31 commit the places import: ok (POST /v2/imports/:id/commit 200)'
          );
          expect(output).toContain('upgraded: yes');
          expect(output).toMatch(/\nresult: done\n?$/);
          expectNothingPrivate(output, app.extra, [
            app.superAdmin.password,
            app.bootstrapSecret,
          ]);
        } finally {
          await app.close();
        }
      },
      540_000
    );
  }
);
