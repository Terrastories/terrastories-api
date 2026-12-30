/**
 * Description text for the transitional Explore answers
 * (docs/EXPLORE-ADAPTER.md, "Descriptions"). Never use it anywhere else.
 *
 * V1 sends the stored text as it is and the Explore client prints it as text,
 * so the "&amp;" and "&lt;" of V2's sanitised HTML would be read by people.
 * This sends the plain character again, but only where HTML cannot read it as
 * markup: escaped text never becomes a tag, nor the entity of a markup sign.
 */

/**
 * Names that HTML reads without a semicolon as a character of markup. Others,
 * as in "?a=1&copy=2", can only become a letter or sign, so they are sent.
 */
const MARKUP_ENTITIES = 'lt|LT|gt|GT|amp|AMP|quot|QUOT';

const TOKENS = new RegExp(
  [
    // A tag, matched to leave it and its attributes alone.
    '</?[A-Za-z](?:"[^"]*"|[^"<>])*>',
    // Not before "#", a name with a semicolon or a markup name: "&amp;lt;" is
    // the text "&lt;", and as "&lt;" it would be read as "<".
    `&amp;(?!#|[A-Za-z0-9]{2,32};|${MARKUP_ENTITIES})`,
    // Only before a character that cannot open a tag, comment or end tag.
    '&lt;(?=[\\t\\n\\f\\r 0-9=])',
  ].join('|'),
  'g'
);

export function exploreDescription(html: string | null): string | null {
  if (html === null || !html.includes('&')) return html;
  return html.replace(TOKENS, (token) =>
    token === '&amp;' ? '&' : token === '&lt;' ? '<' : token
  );
}
