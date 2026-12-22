/**
 * Scan a walkthrough transcript folder for credentials by their shape. A file
 * with a hit is blanked and the exit code is 1. CI runs this before it uploads
 * the folder, so it also covers a run that died before its own checks.
 *
 *   node scripts/walkthrough/transcript-scan.mjs <dir>
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SECRET_SHAPES = [
  /\b[a-f0-9]{64}\b/, // derived keys, tokens, digests
  /ts_session=(?!\*\*\*)[^;\s"]/,
  /\$2[aby]\$\d\d\$[./A-Za-z0-9]/,
  // randomPassword(); the run id prefix on names and slugs is not one
  /\bwt-(?![a-z0-9]{10,12}(?![A-Za-z0-9]))[A-Za-z0-9_-]{24}(?![A-Za-z0-9_-])/,
  /\b[ps]k\.walkthrough\.[a-f0-9]{24}\b/,
];

/** Blank every file holding a credential; returns their names. */
export function scanAndBlank(dir, secrets = []) {
  if (!existsSync(dir)) return [];
  const leaked = [];
  for (const name of readdirSync(dir)) {
    const text = readFileSync(join(dir, name), 'utf8');
    if (
      secrets.some((s) => text.includes(s)) ||
      SECRET_SHAPES.some((shape) => shape.test(text))
    ) {
      writeFileSync(join(dir, name), 'withheld: it held a secret\n');
      leaked.push(name);
    }
  }
  return leaked;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (!process.argv[2]) throw new Error('usage: transcript-scan.mjs <dir>');
  const leaked = scanAndBlank(process.argv[2]);
  if (leaked.length) {
    console.error(`files holding a secret: ${leaked.join(', ')}`);
    process.exit(1);
  }
}
