/**
 * Keep the first entry for each key, preserving order.
 *
 * Stored story_places rows keep their edge multiplicity, but an answer shows a
 * place once and counts it once. Callers pass rows in display order, so the
 * first link wins and the other places keep their order.
 */
export function dedupeByKey<T>(rows: T[], getKey: (row: T) => number): T[] {
  const seen = new Set<number>();
  const result: T[] = [];
  for (const row of rows) {
    const key = getKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(row);
  }
  return result;
}
