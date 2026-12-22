/**
 * Accent- and case-insensitive text order, applied in application code so
 * SQLite/D1 and PostgreSQL cannot disagree (their collations and lower()
 * differ, and D1 has no ICU). Limits: docs/EXPLORE-ADAPTER.md.
 */

/** Comparison key: canonical decomposition, combining marks removed, lowercase. */
function foldForSort(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** Code point order (what SQLite BINARY and PostgreSQL "C" do), not UTF-16. */
function compareCodePoints(a: string, b: string): number {
  for (let i = 0; i < a.length && i < b.length; i++) {
    const difference = a.codePointAt(i)! - b.codePointAt(i)!;
    if (difference !== 0) return difference;
    if (a.codePointAt(i)! > 0xffff) i++;
  }
  return a.length - b.length;
}

/** A sorted copy: folded text, then original text, then id when given. */
export function sortByText<T>(
  items: readonly T[],
  textOf: (item: T) => string,
  idOf: (item: T) => number = () => 0,
  direction: 'asc' | 'desc' = 'asc'
): T[] {
  const sign = direction === 'desc' ? -1 : 1;
  return items
    .map((item) => {
      const text = textOf(item);
      return { item, text, key: foldForSort(text), id: idOf(item) };
    })
    .sort(
      (a, b) =>
        sign *
        (compareCodePoints(a.key, b.key) ||
          compareCodePoints(a.text, b.text) ||
          a.id - b.id)
    )
    .map(({ item }) => item);
}
