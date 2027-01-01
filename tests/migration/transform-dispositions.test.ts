import { describe, expect, it } from 'vitest';
import { REQUIRED_RAILS_TABLES_2025 } from '../../src/migration/rails/contract.js';
import {
  COLUMN_DISPOSITIONS,
  FIELD_DISPOSITIONS,
  findUnregisteredColumns,
  parseDisposition,
} from '../../src/migration/v2/dispositions.js';
import { parseArgs, usage } from '../../scripts/migrate-rails-transform.js';

describe('Stage-2 disposition registry', () => {
  it('has an entry for every pinned Rails column', () => {
    const discovered = Object.fromEntries(
      Object.entries(REQUIRED_RAILS_TABLES_2025).map(([t, c]) => [t, [...c]])
    );
    expect(findUnregisteredColumns(discovered)).toEqual([]);
  });

  it('flags a new column and only uses known dispositions', () => {
    expect(findUnregisteredColumns({ users: ['id', 'brand_new'] })).toEqual([
      'users.brand_new',
    ]);
    for (const table of Object.values(COLUMN_DISPOSITIONS)) {
      for (const value of Object.values(table)) {
        for (const d of parseDisposition(value).dispositions) {
          expect(FIELD_DISPOSITIONS).toContain(d);
        }
      }
    }
  });
});

describe('transform CLI args', () => {
  it('parses repeatable communities and flags', () => {
    expect(
      parseArgs([
        '--bundle',
        'b',
        '--output',
        'o',
        '--community',
        'a',
        '--community',
        '2',
        '--include-system-users',
        '--allow-manual',
      ])
    ).toEqual({
      help: false,
      bundleDir: 'b',
      outputDir: 'o',
      communities: ['a', '2'],
      includeSystemUsers: true,
      allowManual: true,
      requireMediaConversion: false,
    });
  });
  it('parses --require-media-conversion', () => {
    expect(
      parseArgs([
        '--bundle',
        'b',
        '--output',
        'o',
        '--require-media-conversion',
      ])
    ).toMatchObject({ requireMediaConversion: true, allowManual: false });
  });
  it('parses --assign-users and requires a value', () => {
    const args = ['--bundle', 'b', '--output', 'o', '--assign-users'];
    expect(parseArgs([...args, 'list.csv'])).toMatchObject({
      assignUsersFile: 'list.csv',
    });
    expect(() => parseArgs(args)).toThrow(/Missing value/);
    expect(() =>
      parseArgs([...args, 'list.csv', '--assign-users', 'other.csv'])
    ).toThrow(/--assign-users can be given only once/);
    expect(parseArgs(args.slice(0, 4))).not.toHaveProperty('assignUsersFile');
  });
  it('parses --accept-repairs and requires a valid count', () => {
    const args = ['--bundle', 'b', '--output', 'o'];
    expect(
      parseArgs([
        ...args,
        '--accept-repairs',
        '12=7',
        '--accept-repairs',
        '3=0',
      ])
    ).toMatchObject({ acceptRepairs: { '12': 7, '3': 0 } });
    expect(parseArgs(args)).not.toHaveProperty('acceptRepairs');
    expect(() => parseArgs([...args, '--accept-repairs'])).toThrow(
      /Missing value/
    );
    expect(() => parseArgs([...args, '--accept-repairs', 'twelve'])).toThrow(
      /--accept-repairs needs COMMUNITY_ID=COUNT, for example 12=7/
    );
    expect(() =>
      parseArgs([
        ...args,
        '--accept-repairs',
        '12=7',
        '--accept-repairs',
        '12=8',
      ])
    ).toThrow(/--accept-repairs names one community twice/);
  });
  it('names the limits and --accept-repairs in its usage', () => {
    expect(usage()).toContain('[--accept-repairs <community id>=<count> ...]');
    expect(usage()).toMatch(
      /--accept-repairs <community id>=<count>\n\s+Repeatable\. A community with more than 20 repaired or\n\s+left-out rows/
    );
    expect(usage()).toMatch(
      /--allow-manual\s+Exclude MANUAL items[\s\S]*For rehearsals only: the cutover runbook forbids it\s+on the day\./
    );
  });
  it('requires bundle and output, rejects unknown args', () => {
    expect(() => parseArgs(['--bundle', 'b'])).toThrow(/--output/);
    expect(() =>
      parseArgs(['--bundle', 'b', '--output', 'o', '--x', 'y'])
    ).toThrow(/Unknown/);
  });
});
