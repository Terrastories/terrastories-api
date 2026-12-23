/**
 * Fail-closed check of an untrusted SVG before the offline migration renders
 * it. A small strict XML reader, not a sanitizer: anything it does not
 * understand, or that could execute or reach outside the file, rejects the
 * whole image (the original stays archived).
 */

export type SvgRejection =
  | 'svg_not_utf8'
  | 'svg_not_well_formed'
  | 'svg_entity_declaration'
  | 'svg_script'
  | 'svg_external_reference'
  | 'svg_too_complex';

export class SvgRejected extends Error {
  constructor(readonly reason: SvgRejection) {
    super(reason);
    this.name = 'SvgRejected';
  }
}

const MAX_ELEMENTS = 100_000;
const MAX_DEPTH = 200;

export interface CheckedSvg {
  /** The document without its DOCTYPE, safe to hand to the renderer. */
  text: string;
  /** Base64 payloads of embedded raster images, for the caller to bound. */
  rasters: string[];
}

const NAME = /[A-Za-z_][\w.:-]*/y;
const ATTRIBUTE =
  /\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
const PREDEFINED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};
/** Attributes whose value the renderer reads as CSS. */
const CSS_ATTRIBUTES = new Set([
  'style',
  'fill',
  'stroke',
  'filter',
  'clip-path',
  'mask',
  'marker',
  'marker-start',
  'marker-mid',
  'marker-end',
  'cursor',
]);
const DATA_RASTER = /^data:image\/(?:png|jpe?g|gif|webp);base64,/i;

function reject(reason: SvgRejection): never {
  throw new SvgRejected(reason);
}

function decode(raw: string): string {
  return raw.replace(/&([^;&]*;)?/g, (_match, body: string | undefined) => {
    if (body === undefined) reject('svg_not_well_formed');
    const name = body.slice(0, -1);
    if (Object.hasOwn(PREDEFINED, name)) return PREDEFINED[name]!;
    const numeric = /^#(?:x([0-9a-fA-F]{1,6})|([0-9]{1,7}))$/.exec(name);
    if (!numeric) reject('svg_entity_declaration');
    const code = numeric[1]
      ? parseInt(numeric[1], 16)
      : parseInt(numeric[2]!, 10);
    if (code > 0x10ffff) reject('svg_not_well_formed');
    return String.fromCodePoint(code);
  });
}

function checkCss(css: string): void {
  // Escapes could spell url( or @import in ways this check cannot see.
  if (css.includes('\\')) reject('svg_external_reference');
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, ' ');
  if (/@import|image-set\s*\(|image\s*\(|src\s*\(/i.test(plain)) {
    reject('svg_external_reference');
  }
  for (const match of plain.matchAll(/url\s*\(\s*["']?\s*/gi)) {
    if (plain[match.index + match[0].length] !== '#') {
      reject('svg_external_reference');
    }
  }
}

function checkAttribute(name: string, value: string, rasters: string[]): void {
  const colon = name.indexOf(':');
  const prefix = colon < 0 ? '' : name.slice(0, colon);
  const local = name.slice(colon + 1).toLowerCase();
  if (prefix === '' && local.startsWith('on')) reject('svg_script');
  if (name === 'xml:base') reject('svg_external_reference');
  if (local === 'href' || local === 'src') {
    const target = value.trim();
    if (/^(?:java|vb)script:/i.test(target.replace(/\s/g, ''))) {
      reject('svg_script');
    }
    if (target.startsWith('#') || target === '') return;
    const header = DATA_RASTER.exec(target);
    if (!header) reject('svg_external_reference');
    rasters.push(target.slice(header[0].length).replace(/\s/g, ''));
    return;
  }
  if (prefix === '' && CSS_ATTRIBUTES.has(local)) checkCss(value);
  else if (prefix === '' && /url\s*\(/i.test(value)) checkCss(value);
}

export function checkSvg(bytes: Uint8Array): CheckedSvg {
  let source: string;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    reject('svg_not_utf8');
  }
  if (source.includes('\0')) reject('svg_not_utf8');

  const rasters: string[] = [];
  const open: string[] = [];
  const dropped: Array<[number, number]> = [];
  let elements = 0;
  let rootClosed = false;
  let at = 0;

  const until = (terminator: string, from: number): number => {
    const end = source.indexOf(terminator, from);
    if (end < 0) reject('svg_not_well_formed');
    return end + terminator.length;
  };
  const styleText = (text: string): void => {
    if (open.at(-1)?.split(':').pop() === 'style') checkCss(text);
  };

  while (at < source.length) {
    if (source[at] !== '<') {
      let end = source.indexOf('<', at);
      if (end < 0) end = source.length;
      const text = source.slice(at, end);
      if (open.length === 0) {
        if (text.trim() !== '') reject('svg_not_well_formed');
      } else {
        styleText(decode(text));
      }
      at = end;
      continue;
    }
    if (source.startsWith('<!--', at)) {
      at = until('-->', at + 4);
      continue;
    }
    if (source.startsWith('<![CDATA[', at)) {
      if (open.length === 0) reject('svg_not_well_formed');
      const end = until(']]>', at + 9);
      styleText(source.slice(at + 9, end - 3));
      at = end;
      continue;
    }
    if (source.startsWith('<!DOCTYPE', at)) {
      // Only an external identifier without an internal subset, and it is
      // removed before rendering: no entity can ever be declared.
      const match =
        /<!DOCTYPE\s+svg(?:\s+(?:PUBLIC\s+(?:"[^"]*"|'[^']*')\s+|SYSTEM\s+)(?:"[^"]*"|'[^']*'))?\s*>/y;
      match.lastIndex = at;
      if (elements > 0 || !match.test(source)) {
        reject('svg_entity_declaration');
      }
      dropped.push([at, match.lastIndex]);
      at = match.lastIndex;
      continue;
    }
    if (source.startsWith('<!', at)) reject('svg_entity_declaration');
    if (source.startsWith('<?', at)) {
      const end = until('?>', at + 2);
      const instruction = source.slice(at, end);
      // Only the XML declaration: xml-stylesheet and friends load resources.
      if (!/^<\?xml\s/.test(instruction)) reject('svg_external_reference');
      const encoding = /encoding\s*=\s*["']([^"']*)["']/.exec(instruction)?.[1];
      if (encoding !== undefined && !/^(utf-8|us-ascii)$/i.test(encoding)) {
        reject('svg_not_utf8');
      }
      at = end;
      continue;
    }
    if (source.startsWith('</', at)) {
      const match = /<\/([A-Za-z_][\w.:-]*)\s*>/y;
      match.lastIndex = at;
      const closed = match.exec(source);
      if (!closed || closed[1] !== open.pop()) reject('svg_not_well_formed');
      if (open.length === 0) rootClosed = true;
      at = match.lastIndex;
      continue;
    }

    NAME.lastIndex = at + 1;
    const tag = NAME.exec(source)?.[0];
    if (tag === undefined || rootClosed) reject('svg_not_well_formed');
    const local = tag.slice(tag.indexOf(':') + 1).toLowerCase();
    if (elements === 0 && local !== 'svg') reject('svg_not_well_formed');
    if (++elements > MAX_ELEMENTS) reject('svg_too_complex');
    if (local === 'script' || local === 'handler' || local === 'listener') {
      reject('svg_script');
    }
    if (['foreignobject', 'include', 'iframe'].includes(local)) {
      reject('svg_external_reference');
    }
    let next = NAME.lastIndex;
    for (;;) {
      ATTRIBUTE.lastIndex = next;
      const attribute = ATTRIBUTE.exec(source);
      if (!attribute) break;
      checkAttribute(
        attribute[1]!,
        decode(attribute[2] ?? attribute[3]!),
        rasters
      );
      next = ATTRIBUTE.lastIndex;
    }
    const close = /\s*(\/?)>/y;
    close.lastIndex = next;
    const ending = close.exec(source);
    if (!ending) reject('svg_not_well_formed');
    if (ending[1] === '') {
      open.push(tag);
      if (open.length > MAX_DEPTH) reject('svg_too_complex');
    } else if (open.length === 0) {
      rootClosed = true;
    }
    at = close.lastIndex;
  }
  if (!rootClosed || open.length > 0) reject('svg_not_well_formed');

  let text = '';
  let from = 0;
  for (const [start, end] of dropped) {
    text += source.slice(from, start);
    from = end;
  }
  return { text: text + source.slice(from), rasters };
}
