/**
 * Idempotent CLI wrapper to backfill normalized user identities
 * (`email_normalized`, `username_normalized`, `display_name`) for rows left
 * NULL by SQL migrations (notably non-ASCII email addresses).
 *
 * Usage:
 *   npx tsx scripts/backfill-user-identity.ts
 */

import { closeDb, getDb } from '../src/db/index.js';
import { backfillUserIdentity } from '../src/db/backfill-user-identity.js';

async function main(): Promise<void> {
  const db = await getDb();
  // Closing ends the PostgreSQL pool, so the process can exit.
  const result = await backfillUserIdentity(db).finally(closeDb);
  console.log(
    `Backfilled user identities: scanned=${result.scanned}, updated=${result.updated}, drifted=${result.drifted}`
  );
  if (result.drifted > 0) {
    console.warn(
      `Identity normalization drift repaired for user IDs: ${result.driftedUserIds.join(', ')}`
    );
  }
}

main().catch((error) => {
  console.error('Failed to backfill user identities:', error);
  process.exitCode = 1;
});
