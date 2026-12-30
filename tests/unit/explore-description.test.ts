/**
 * Descriptions in the Explore answers (#428): "&" and a lone "<" are sent as
 * V1 sends them, and no escaped text ever becomes markup.
 */
import { fromHtml } from 'hast-util-from-html';
import { describe, expect, it } from 'vitest';
import { exploreDescription } from '../../src/shared/utils/explore-description.js';
import {
  runSanitiser,
  sanitizeDescriptionForMigration,
} from '../../src/shared/utils/safe-description.js';

/** What V2 stores for a V1 description. */
const stored = (raw: string) => sanitizeDescriptionForMigration(raw).html;
const served = (raw: string) => exploreDescription(stored(raw))!;

/** Elements and attributes, and how many "<" the text holds, as HTML reads it. */
const structure = (html: string) =>
  JSON.stringify(fromHtml(html, { fragment: true }), (key, value) =>
    key === 'position' || key === 'data'
      ? undefined
      : key === 'value'
        ? String(value).split('<').length
        : value
  );

/** The served text, read as HTML, must have the markup of the stored HTML. */
function expectSameMeaning(raw: string) {
  const html = stored(raw);
  const out = exploreDescription(html)!;
  const again = runSanitiser(out, 'migration', false);
  // Beside markup, HTML reads a served "&copy" as the sign: other text, but
  // never markup.
  const read = /<[a-z/!?]/i.test(out)
    ? html.replace(/&amp;copy(?![A-Za-z0-9]*;)/g, '©')
    : html;
  expect(again.html, raw).toBe(read);
  expect(again.removedNodes, raw).toBe(0);
  expect(structure(out), raw).toBe(structure(html));
}

describe('exploreDescription', () => {
  it.each([
    'fish & water',
    'Q&A, R&D and B&B',
    'fish&chips',
    'a < b && c > d',
    'She said "no" & left; 1 < 2 > 0',
    'I <3 this & that',
    'Line one\nLine two "quoted" & <b>bold</b>',
    'see https://example.org/?a=1&page=2',
    '&',
    'ends with &',
    '&&&',
    'https://example.org/?a=1&copy=2&reg=3&para=4',
    'Norte&para, &copy',
    'Água & Terra — 河流 & 🌊',
  ])('sends %j as V1 does', (raw) => {
    expect(served(raw)).toBe(raw);
    expectSameMeaning(raw);
  });

  // shadow:compare trusts this code (rule sanitizedHtml), so its results are
  // written out here and not computed.
  it.each([
    [
      'Plain text, "quoted", it\'s 100% #1.',
      'Plain text, "quoted", it\'s 100% #1.',
    ],
    ['https://example.org/a?b=1&c=2#d', 'https://example.org/a?b=1&c=2#d'],
    ['Line one\n\n  Line two  ', 'Line one\n\n  Line two  '],
    ['<p>a <em>b</em><br>c</p>', '<p>a <em>b</em><br>c</p>'],
    ['<ul><li>one</li></ul>', '<ul><li>one</li></ul>'],
    ['<p>a</p><script>alert(1)</script>', '<p>a</p>'],
    ['a<style>p{}</style><!-- c -->b', 'ab'],
    ['<h1>T</h1><img src="x" onerror="alert(1)">', '<p>T</p>'],
    ['<p style="color:red" onclick="x()">a</p>', '<p>a</p>'],
    ['<a href="javascript:alert(1)">a</a>', 'a'],
    [
      '<a href="https://example.org/?a=1&b=2" target="_blank">a</a>',
      '<a href="https://example.org/?a=1&amp;b=2" rel="noopener noreferrer nofollow">a</a>',
    ],
    ['<b>a', '<b>a</b>'],
    ['caf&eacute; &amp; &lt;b&gt;', 'café & &lt;b>'],
  ])('turns %j into %j', (raw, expected) => {
    expect(served(raw)).toBe(expected);
  });

  it('keeps null and empty', () => {
    expect(exploreDescription(null)).toBeNull();
    expect(exploreDescription('')).toBe('');
  });

  it.each([
    [
      '&lt;script&gt;alert(1)&lt;/script&gt;',
      '&lt;script>alert(1)&lt;/script>',
    ],
    ['&amp;lt;script&amp;gt;', '&amp;lt;script&amp;gt;'],
    ['&amp;amp;lt;script&amp;amp;gt;', '&amp;amp;lt;script&amp;amp;gt;'],
    ['&#60;script&#62;', '&lt;script>'],
    ['&amp;#60;script&amp;#x3e;', '&amp;#60;script&amp;#x3e;'],
    ['&#38;lt;script', '&amp;lt;script'],
    ['&ampltscript', '&amp;ampltscript'],
    ['?a=1&lt=2&quot=3', '?a=1&amp;lt=2&amp;quot=3'],
    ['&#60script&#62', '&amp;#60script&amp;#62'],
    ['&amp;LTscript&amp;GT', '&amp;LTscript&amp;GT'],
    ['&lt;/p&gt;', '&lt;/p>'],
    ['&lt;!-- x --&gt;', '&lt;!-- x -->'],
    ['&lt;?php', '&lt;?php'],
    ['&lt;', '&lt;'],
    ['&lt;<b>x</b>', '&lt;<b>x</b>'],
  ])('keeps %j escaped', (raw, expected) => {
    expect(served(raw)).toBe(expected);
    expectSameMeaning(raw);
  });

  it('does not touch entities in attributes', () => {
    const raw =
      '<a href="https://example.org/?a=1&b=2&amp;lt=3">a & b</a> & ' +
      '<a href="mailto:x@example.org?subject=1 > 0 & more">mail</a>';
    const html = stored(raw);
    const tags = (text: string) => text.match(/<a [^>]*"[^"]*"[^"]*"[^"]*">/g);
    expect(tags(html)).toHaveLength(2);
    expect(tags(served(raw))).toEqual(tags(html));
    expect(served(raw)).toContain('>a & b</a> & <a ');
    expectSameMeaning(raw);
  });

  it('never restores what the sanitiser removed', () => {
    expect(
      served('a & b<script>x && y</script><img src=x onerror="a&b">')
    ).toBe('a & b');
    expect(served('<a href="javascript:a&b">x & y</a>')).toBe('x & y');
    expect(served('a & <scr<script>ipt>alert(1)')).not.toContain('<');
  });

  it('means the same for every mix of hostile parts', () => {
    const parts = [
      ...['&', '&amp;', '&amp;amp;', '&lt;', '&amp;lt;', '&#60;', '&#x3c;'],
      ...['<', '>', '&gt;', '#60;', 'lt;', 'lt', 'LT', 'amp;', ';', '#', '='],
      ...['script', '/script', '!--', '-->', '?', ' ', '\n', '\t', '3', 'x'],
      ...['"', "'", 'copy', 'notin;', '<b>', '</b>', '<p', '<a href="?a&lt;">'],
      ...['<a href="https://e.org/?a&amp;lt;b">', '</a>', '<!--', '\u00a0'],
    ];
    // Fixed seed: every run tests the same texts.
    let seed = 428;
    const next = () => (seed = (seed * 48271) % 2147483647);
    for (const a of parts)
      for (const b of parts)
        for (const c of ['', ' ', 'x']) expectSameMeaning(a + b + c);
    for (let i = 0; i < 4000; i++)
      expectSameMeaning(
        Array.from(
          { length: 3 + (next() % 7) },
          () => parts[next() % parts.length]
        ).join('')
      );
  });

  it('never adds "<" before a character that can open markup', () => {
    for (let code = 1; code < 0x250; code++) {
      const char = String.fromCharCode(code);
      const out = exploreDescription('&lt;' + char)!;
      if (/[A-Za-z/!?]/.test(char)) expect(out).toBe('&lt;' + char);
    }
  });

  it('stays fast on long unclosed text', () => {
    const start = performance.now();
    for (const part of ['<a', '<a"', '&amp;a', '<a""', '&amp;'])
      exploreDescription('&amp;' + part.repeat(20_000));
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
