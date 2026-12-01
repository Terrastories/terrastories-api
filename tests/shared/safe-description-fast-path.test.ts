import { describe, expect, it, vi } from 'vitest';
import { fromHtml } from 'hast-util-from-html';

vi.mock('hast-util-from-html', async (importOriginal) => {
  const actual = await importOriginal<typeof import('hast-util-from-html')>();
  return { ...actual, fromHtml: vi.fn(actual.fromHtml) };
});

import {
  DESCRIPTION_MAX_LENGTH,
  descriptionPlainText,
  InvalidDescriptionError,
  sanitizeDescriptionForMigration,
  runSanitiser,
  validateDescriptionForWrite,
} from '../../src/shared/utils/safe-description.js';

// Deterministic PRNG (mulberry32) so a failure reproduces.
function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [
  'a',
  'Z',
  '0',
  '9',
  ' ',
  '  ',
  '\n',
  '\n\n',
  '\t',
  '.',
  ',',
  ';',
  ':',
  '!',
  '?',
  '"',
  "'",
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  '-',
  '_',
  '/',
  '\\',
  '@',
  '#',
  '%',
  '*',
  '+',
  '=',
  '|',
  '~',
  '$',
  '^',
  '`',
  'é',
  'ñ',
  'ü',
  '日本語',
  'ж',
  '😀',
  '👩‍👩‍👧',
  '\u00a0',
  '\u200b',
  '\u2003',
  '\u3000',
  'javascript:alert(1)',
  'https://example.org/a?b=c',
  'hello world',
  'x'.repeat(50),
  '&',
  '<',
  '>',
  '&amp;',
  '<b>',
  '</p>',
  '<!--',
  '\r',
  '\r\n',
  '\u0000',
  '\u2028',
  '\ufffd',
];

const EDGE = [
  '',
  ' ',
  '  ',
  '\n',
  ' leading',
  'trailing ',
  '\nleading newline',
  'trailing newline\n',
  'a\n\n\nb',
  'a \t b',
  '\t',
  'plain',
  'a"b\'c',
  'x > y',
  '1 < 2',
  'AT&T',
  '&amp;',
  'a\r\nb',
  'a\u0000b',
  'zero\u200bwidth',
  'ünïcödé 日本語 😀',
  '\u00a0nbsp\u00a0',
  '  multiple   spaces  ',
  '-->',
  '<!-- c -->',
  'a\u2028b',
  'a\ufdd0b',
  'a\u{1fffe}b',
  '\ue000',
];

// Independent of the production predicate: no markup/entity/control chars.
const isPlain = (s: string) => /^[^<>&\p{C}\u{2028}\u{2029}]*$/u.test(s);

function build(r: () => number): string {
  const n = Math.floor(r() * 12);
  let s = '';
  for (let i = 0; i < n; i++) s += PIECES[Math.floor(r() * PIECES.length)];
  return s;
}

function expectSame(input: string) {
  const viaFull = runSanitiser(input, 'runtime', false);
  const migFull = runSanitiser(input, 'migration', false);
  const viaPublic = validateDescriptionForWrite(input);
  expect(viaPublic.html, JSON.stringify(input)).toBe(viaFull.html);
  expect(viaPublic.changed).toBe(viaFull.changed);
  expect(viaPublic.plainText).toBe(descriptionPlainText(viaFull.html));
  const mig = sanitizeDescriptionForMigration(input);
  expect(mig.html).toBe(migFull.html);
  expect(mig.changed).toBe(migFull.changed);
  expect(mig.droppedHrefs).toBe(migFull.droppedHrefs);
  expect(mig.removedNodes).toBe(migFull.removedNodes);
  if (isPlain(input)) {
    // The fast path returns the input verbatim, so the full pipeline must too.
    expect(viaFull.html, JSON.stringify(input)).toBe(input);
    expect(viaFull.changed).toBe(false);
    expect(viaFull.droppedHrefs).toBe(0);
    expect(viaFull.removedNodes).toBe(0);
  }
}

describe('plain-text description fast path', () => {
  it('matches the full pipeline on edge inputs', () => {
    for (const input of EDGE) expectSame(input);
  });

  it('matches the full pipeline on 5000 generated inputs', () => {
    const r = rng(295);
    let eligible = 0;
    for (let i = 0; i < 5000; i++) {
      const input = build(r);
      if (isPlain(input)) eligible += 1;
      expectSame(input);
    }
    expect(eligible).toBeGreaterThan(500);
  });

  it('bypasses the parser for plain text and still parses markup', () => {
    const parse = vi.mocked(fromHtml);
    parse.mockClear();
    // Migration sanitising has no plain-text projection: the parser must not run.
    sanitizeDescriptionForMigration('Another plain line\nwith a break.');
    expect(parse).not.toHaveBeenCalled();
    // Runtime writes project the plain text from the input: no parser either.
    const runtime = validateDescriptionForWrite(
      'Just some plain text, nothing else.'
    );
    expect(parse).not.toHaveBeenCalled();
    expect(runtime.plainText).toBe('Just some plain text, nothing else.');
    expect(runtime.changed).toBe(false);
    parse.mockClear();
    sanitizeDescriptionForMigration('<p>markup</p>');
    expect(parse).toHaveBeenCalled();
    parse.mockClear();
    sanitizeDescriptionForMigration('a & b');
    expect(parse).toHaveBeenCalled();
  });
});

// Forced full pipeline oracle: the same sequence `validateDescriptionForWrite`
// performs, but with the sanitiser fast path disabled.
type Outcome =
  { html: string; changed: boolean; plainText: string } | { error: string };

function describeError(error: unknown): string {
  return error instanceof InvalidDescriptionError
    ? error.reason
    : `unexpected:${String(error)}`;
}

function forcedFullPipeline(input: string): Outcome {
  try {
    const full = runSanitiser(input, 'runtime', false);
    if (Array.from(full.html).length > DESCRIPTION_MAX_LENGTH) {
      return { error: 'MAX_LENGTH_EXCEEDED' };
    }
    return {
      html: full.html,
      changed: full.changed,
      plainText: descriptionPlainText(full.html),
    };
  } catch (error) {
    return { error: describeError(error) };
  }
}

function publicFastPath(input: string): Outcome {
  try {
    const result = validateDescriptionForWrite(input);
    return {
      html: result.html,
      changed: result.changed,
      plainText: result.plainText,
    };
  } catch (error) {
    return { error: describeError(error) };
  }
}

const MAX = DESCRIPTION_MAX_LENGTH;

describe('runtime write parity with the forced full pipeline', () => {
  const CASES: ReadonlyArray<readonly [string, string]> = [
    [
      'unicode and whitespace',
      'Ünïcödé 日本語 😀 \u00a0 \u2003  two  spaces\n\tand a tab\n',
    ],
    ['html entities', 'AT&amp;T &lt;3 &quot;quoted&quot; &#x1F600;'],
    [
      'markup and invalid link',
      '<p>Hello <a href="javascript:alert(1)">link</a></p>',
    ],
    ['allowed markup', '<p>Hello <strong>world</strong><br>again</p>'],
    ['crlf', 'line one\r\nline two\r\n'],
    ['malformed utf-16 high surrogate', 'a\uD800b'],
    ['malformed utf-16 low surrogate', '\uDC00'],
    ['just under max length', 'x'.repeat(MAX - 1)],
    ['at max length', 'x'.repeat(MAX)],
    ['over max length', 'x'.repeat(MAX + 1)],
    ['at max code points with astral chars', '😀'.repeat(MAX / 2)],
    ['over max code points with astral chars', '😀'.repeat(MAX / 2 + 1)],
  ];

  it.each(CASES)('matches for %s', (_label, input) => {
    expect(publicFastPath(input)).toEqual(forcedFullPipeline(input));
  });

  it('makes zero parser calls for eligible runtime writes', () => {
    const parse = vi.mocked(fromHtml);
    const eligible = [
      'A short plain description.',
      'Ünïcödé 日本語 😀 and   whitespace\n\twith icons',
      'x'.repeat(MAX),
    ];
    for (const input of eligible) {
      parse.mockClear();
      const result = validateDescriptionForWrite(input);
      expect(parse, JSON.stringify(input.slice(0, 40))).not.toHaveBeenCalled();
      // Projection is the already-length-checked input, still branded PlainText.
      expect(result.html).toBe(input);
      expect(result.changed).toBe(false);
      expect(result.plainText).toBe(input);
    }
  });

  it('still invokes the parser for fallback runtime writes', () => {
    const parse = vi.mocked(fromHtml);
    const fallback = [
      'a & b',
      '<p>markup</p>',
      'line one\r\nline two',
      'zero\u200bwidth',
      '<a href="javascript:alert(1)">x</a>',
    ];
    for (const input of fallback) {
      parse.mockClear();
      try {
        validateDescriptionForWrite(input);
      } catch {
        // Invalid inputs may throw after the parse; that is expected here.
      }
      expect(parse, JSON.stringify(input.slice(0, 40))).toHaveBeenCalled();
    }
  });
});
