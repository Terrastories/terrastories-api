import { describe, expect, it } from 'vitest';
import { sortByText } from '../../src/shared/utils/text-sort.js';

describe('sortByText', () => {
  // Equal texts arrive in reverse id order, so only the id can order them.
  const rows = [
    { id: 3, name: 'Zulu' },
    { id: 2, name: 'Água' },
    { id: 1, name: 'Água' },
  ];
  const ids = (direction: 'asc' | 'desc') =>
    sortByText(
      rows,
      (row) => row.name,
      (row) => row.id,
      direction
    ).map((row) => row.id);

  it('breaks ties by id, and reverses them with the direction', () => {
    expect(ids('asc')).toEqual([1, 2, 3]);
    expect(ids('desc')).toEqual([3, 2, 1]);
  });
});
