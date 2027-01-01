/**
 * The walkthrough's stand-in migrated community on the real Workers build:
 * src/worker.ts bundled by esbuild and running in workerd through Miniflare
 * with D1 `DB` and R2 `MEDIA` (the same runtime as qa:personas:workers).
 * Used by the Workers walkthrough test and for local rehearsals. Credentials
 * are generated at runtime and returned in memory only. Pass `--d1` to the
 * walkthrough against it: D1 allows one committed import per UTC day.
 */
import { randomBytes } from 'node:crypto';
import { drizzle } from 'drizzle-orm/d1';
import {
  applyD1Migrations,
  bundleWorkerModule,
  startWorkerRuntime,
} from '../../tests/helpers/worker-runtime.js';
import { WORKER_GATEWAY } from '../qa/workers-fixture.js';
import { seedStandIn, seedStandInMedia, type SeedExtra } from './local-app.js';

export interface WorkersApp {
  baseUrl: string;
  community: string;
  bootstrapSecret: string;
  admin: { identifier: string; password: string };
  superAdmin: { identifier: string; password: string };
  env: Record<string, string>;
  close: () => Promise<void>;
}

export interface WorkersAppOptions {
  /**
   * Give the stand-in community admin an active recovery code so the
   * recovery-code gate (SPEC-V2 §7) lets a --login-real-admin run through.
   * Default false: the admin is gated, as an untouched migrated admin is.
   */
  adminRecoveryCode?: boolean;
}

export async function startWorkersApp(
  options?: WorkersAppOptions & { seedExtra?: undefined }
): Promise<WorkersApp>;
export async function startWorkersApp<T>(
  options: WorkersAppOptions & { seedExtra: SeedExtra<T> }
): Promise<WorkersApp & { extra: T }>;
export async function startWorkersApp<T>(
  options: WorkersAppOptions & { seedExtra?: SeedExtra<T> } = {}
): Promise<WorkersApp & { extra: T | undefined }> {
  const serverSecret = randomBytes(24).toString('hex');
  const bootstrapSecret = randomBytes(24).toString('hex');
  const script = await bundleWorkerModule(WORKER_GATEWAY);
  const mf = startWorkerRuntime(script, {
    ENVIRONMENT: 'test',
    AUTH_SERVER_SECRET: serverSecret,
    BOOTSTRAP_SECRET: bootstrapSecret,
  });
  try {
    const d1 = await mf.getD1Database('DB');
    await applyD1Migrations(d1);
    const db = drizzle(d1);
    const seeded = await seedStandIn(db);
    const bucket = await mf.getR2Bucket('MEDIA');
    const put = (key: string, bytes: Uint8Array) =>
      bucket.put(key, bytes, {
        httpMetadata: { contentType: 'image/png' },
      });
    await seedStandInMedia(db, seeded, put, {
      adminRecoveryCode: options.adminRecoveryCode,
    });
    const extra = await options.seedExtra?.(db, put, {
      slug: seeded.slug,
      admin: seeded.admin,
    });
    const url = await mf.ready;
    return {
      baseUrl: url.origin,
      community: seeded.slug,
      bootstrapSecret,
      admin: seeded.admin,
      superAdmin: seeded.superAdmin,
      extra,
      env: {
        WT_ADMIN_IDENTIFIER: seeded.admin.identifier,
        WT_ADMIN_PASSWORD: seeded.admin.password,
        WT_SUPER_IDENTIFIER: seeded.superAdmin.identifier,
        WT_SUPER_PASSWORD: seeded.superAdmin.password,
        WT_BOOTSTRAP_SECRET: bootstrapSecret,
        WT_D1: '1',
      },
      close: () => mf.dispose(),
    };
  } catch (error) {
    await mf.dispose().catch(() => undefined);
    throw error;
  }
}
