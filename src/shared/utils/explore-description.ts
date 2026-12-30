/**
 * Description text for the transitional Explore answers
 * (docs/EXPLORE-ADAPTER.md, "Descriptions"). Never use it anywhere else.
 *
 * V1 sends the stored text as it is and the Explore client prints it as text,
 * so the "&amp;" and "&lt;" of V2's sanitised HTML would be read by people.
 * This sends the plain character again, but only where HTML reads the plain
 * and the escaped form alike. Read as HTML, the result means exactly what the
 * sanitised HTML means: escaped text never becomes an entity or a tag.
 */

/** Named entities that HTML also reads without a semicolon. */
const BARE_ENTITIES = `
  AElig AMP Aacute Acirc Agrave Aring Atilde Auml COPY Ccedil ETH Eacute
  Ecirc Egrave Euml GT Iacute Icirc Igrave Iuml LT Ntilde Oacute Ocirc
  Ograve Oslash Otilde Ouml QUOT REG THORN Uacute Ucirc Ugrave Uuml Yacute
  aacute acirc acute aelig agrave amp aring atilde auml brvbar ccedil cedil
  cent copy curren deg divide eacute ecirc egrave eth euml frac12 frac14
  frac34 gt iacute icirc iexcl igrave iquest iuml laquo lt macr micro
  middot nbsp not ntilde oacute ocirc ograve ordf ordm oslash otilde ouml
  para plusmn pound quot raquo reg sect shy sup1 sup2 sup3 szlig thorn
  times uacute ucirc ugrave uml uuml yacute yen yuml
`
  .trim()
  .split(/\s+/)
  .join('|');

const TOKENS = new RegExp(
  [
    // A tag, matched to leave it and its attributes alone.
    '</?[A-Za-z](?:"[^"]*"|[^"<>])*>',
    // Not before "#", a name with a semicolon or a bare name: "&amp;lt;" is
    // the text "&lt;", and as "&lt;" it would be read as "<".
    `&amp;(?!#|[A-Za-z0-9]{2,32};|${BARE_ENTITIES})`,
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
