/**
 * In a description without markup, "&" that does not start a complete entity is
 * text (#428). HTML would read "&copy=2" as "©=2", which breaks addresses.
 * Beside a tag or a comment, HTML reads it as usual.
 */
import { describe, expect, it } from 'vitest';
import {
  descriptionPlainText,
  sanitizeDescriptionForMigration,
  validateDescriptionForWrite,
} from '../../src/shared/utils/safe-description.js';

describe('"&" without a complete entity', () => {
  it.each([
    [
      'https://e.org/?a=1&copy=2&reg=3',
      'https://e.org/?a=1&amp;copy=2&amp;reg=3',
    ],
    ['Norte&para &not &times', 'Norte&amp;para &amp;not &amp;times'],
    [
      '&copy &#169 &#xa9 &#x &#;',
      '&amp;copy &amp;#169 &amp;#xa9 &amp;#x &amp;#;',
    ],
    // Complete entities are still read.
    ['&copy; &#169; &#XA9; &eacute; &lt;b&gt;', '© © © é &lt;b>'],
    ['a & b && c', 'a &amp; b &amp;&amp; c'],
    // Hostile: none of these becomes markup or a link.
    ['&ltscript&gtalert(1)', '&amp;ltscript&amp;gtalert(1)'],
    ['&#60script&#62x', '&amp;#60script&amp;#62x'],
    ['&#x3cscript>x', '&amp;#x3cscript>x'],
    ['&ampltscript', '&amp;ampltscript'],
    ['&amp;lt;script&amp;gt;', '&amp;lt;script&amp;gt;'],
    // A "<" that cannot open a tag is text too.
    [
      '1 < 2, A &amp; B: https://e.org/?a=1&copy=2',
      '1 &lt; 2, A &amp; B: https://e.org/?a=1&amp;copy=2',
    ],
    ['a <&ltscript> <3 &gt', 'a &lt;&amp;ltscript> &lt;3 &amp;gt'],
    // Only names that HTML knows are entities.
    [
      'https://e.org/?a=1&copycat;=2&notin;&semi;',
      'https://e.org/?a=1&amp;copycat;=2∉;',
    ],
    // Beside a tag or comment, HTML also reads names and numbers without the ";".
    ['<b>&lt</b>script', '<b>&lt;</b>script'],
    ['&<script>x</script>lt;b', '&amp;lt;b'],
    ['<img alt="&copy" src=x onerror=x>&copy', '©'],
    ['<!-- &copy --><style>&lt</style>a', 'a'],
    ['<xmp>a & b &lt;</xmp>', 'a &amp; b &amp;lt;'],
    ['<p>A &copy B</p>', '<p>A © B</p>'],
    ['<p>A &copy B</p><!-- <xmp -->', '<p>A © B</p>'],
  ])('stores %j as %j', (raw, expected) => {
    const { html } = sanitizeDescriptionForMigration(raw);
    expect(html).toBe(expected);
    // Stored text is final: cleaning it again changes nothing.
    expect(sanitizeDescriptionForMigration(html).html).toBe(expected);
    expect(validateDescriptionForWrite(raw).html).toBe(expected);
  });

  it('keeps the plain text as it was typed', () => {
    const raw = 'https://e.org/?a=1&copy=2&lt=3';
    const { html } = sanitizeDescriptionForMigration(raw);
    expect(descriptionPlainText(html)).toBe(raw);
  });

  it('keeps addresses in links', () => {
    expect(
      sanitizeDescriptionForMigration(
        '<a href="https://e.org/?a=1&copy=2&amp;b=3">x</a>'
      ).html
    ).toBe(
      '<a href="https://e.org/?a=1&amp;copy=2&amp;b=3" rel="noopener noreferrer nofollow">x</a>'
    );
  });

  it('reads "&#47" in a link as HTML does', () => {
    const raw = '<a href="https://e.org/a&#47b">link</a>';
    const expected =
      '<a href="https://e.org/a/b" rel="noopener noreferrer nofollow">link</a>';
    expect(sanitizeDescriptionForMigration(raw).html).toBe(expected);
    expect(validateDescriptionForWrite(raw).html).toBe(expected);
  });

  it.each([
    'java&#115cript:alert(1)',
    '&#106avascript:alert(1)',
    '&#x6aavascript:alert(1)',
    'java&#115;cript:alert(1)',
    'javascript&#58alert(1)',
    'javascript&colon;alert(1)',
    'java&Tab;script:alert(1)',
  ])('drops the link %j', (href) => {
    const raw = `<a href="${href}">x</a>`;
    expect(sanitizeDescriptionForMigration(raw)).toMatchObject({
      html: 'x',
      droppedHrefs: 1,
    });
    expect(() => validateDescriptionForWrite(raw)).toThrow();
  });
});
