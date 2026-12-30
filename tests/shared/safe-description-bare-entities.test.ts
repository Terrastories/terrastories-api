/**
 * "&" that does not start a complete entity is text (#428). HTML would read
 * "&copy=2" as "©=2", which breaks addresses in plain text.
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
    ['<b>&lt</b>script', '<b>&amp;lt</b>script'],
    ['&<script>x</script>lt;b', '&amp;lt;b'],
    ['<img alt="&copy" src=x onerror=x>&copy', '&amp;copy'],
    ['<!-- &copy --><style>&lt</style>a', 'a'],
    // Raw text elements read no entities at all, so nothing is escaped twice.
    ['<xmp>a & b &lt;</xmp>', 'a &amp; b &amp;lt;'],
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
