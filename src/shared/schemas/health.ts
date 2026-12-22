/**
 * Zod wire schemas for the unauthenticated runtime probes (`GET /health`,
 * `GET /ready`, src/hono-app.ts). Liveness is unconditional; readiness
 * answers only after its probes pass, so a failure is a 503/500 error body,
 * never a success shape with a different status string.
 */
import { z } from 'zod';

/** GET /health 200 body. */
export const HealthResponseSchema = z
  .object({
    status: z.literal('ok'),
  })
  .strict();
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/** GET /ready 200 body (probes passed). */
export const ReadyResponseSchema = z
  .object({
    status: z.literal('ready'),
    /** True while the field-kit plain-HTTP opt-in is on (SPEC-V2 §7). */
    plainHttp: z.boolean(),
  })
  .strict();
export type ReadyResponse = z.infer<typeof ReadyResponseSchema>;
