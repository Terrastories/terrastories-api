/**
 * Fail-closed check of an untrusted SVG before the offline migration renders
 * it. A small strict XML reader: anything it does not understand, or that could
 * execute or reach outside the file, rejects the whole image (the original
 * stays archived). The renderer never sees the source bytes, only the checked
 * tree written out again, so the two cannot read the document differently.
 * Every step is linear in the input; it runs inside the killable render child.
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
/** Editor-declared entities (Illustrator namespace URIs): literal and small. */
const MAX_ENTITIES = 16;
const MAX_ENTITY_LENGTH = 200;
const MAX_ENTITY_REFERENCES = 1000;

export interface CheckedSvg {
  /** The checked tree written out again: what the renderer is given. */
  text: string;
  /** Base64 payloads of embedded raster images, for the caller to bound. */
  rasters: string[];
}

const NAME = /[A-Za-z_][\w.:-]*/y;
const ATTRIBUTE = /\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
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

interface Entities {
  declared: Map<string, string>;
  used: number;
}

/** Sticky, and [^;&] stops at the next reference: linear however many '&'. */
const REFERENCE = /&([^;&]*);/y;

function resolveReference(name: string, entities: Entities): string {
  if (Object.hasOwn(PREDEFINED, name)) return PREDEFINED[name]!;
  const numeric = /^#(?:x([0-9a-fA-F]{1,6})|([0-9]{1,7}))$/.exec(name);
  if (!numeric) {
    const value = entities.declared.get(name);
    if (value === undefined) reject('svg_entity_declaration');
    if (++entities.used > MAX_ENTITY_REFERENCES) reject('svg_too_complex');
    return value;
  }
  const code = numeric[1]
    ? parseInt(numeric[1], 16)
    : parseInt(numeric[2]!, 10);
  if (code > 0x10ffff) reject('svg_not_well_formed');
  return String.fromCodePoint(code);
}

// Not String.replace: it gathers every match before the first can be refused.
function decode(raw: string, entities: Entities): string {
  let at = raw.indexOf('&');
  if (at < 0) return raw;
  let decoded = '';
  let from = 0;
  while (at >= 0) {
    REFERENCE.lastIndex = at;
    const reference = REFERENCE.exec(raw);
    if (!reference) reject('svg_not_well_formed');
    decoded += raw.slice(from, at) + resolveReference(reference[1]!, entities);
    from = REFERENCE.lastIndex;
    at = raw.indexOf('&', from);
  }
  return decoded + raw.slice(from);
}

/**
 * One pass over the CSS: comments become a space; strings are kept. Refused:
 * escapes, an unterminated comment or string, a newline or comment opener
 * inside a string, and any url() that is not a plain #fragment.
 */
function checkCss(css: string): void {
  // Escapes could spell url( or @import in ways this check cannot see.
  if (css.includes('\\')) reject('svg_external_reference');
  // A url token has its own rules ("/*" is not a comment inside it), so only
  // the one plain form is accepted and it is consumed whole.
  const fragment =
    /url\(\s*(?:#[^\s"'()/*]*|"#[^\s"'()/*]*"|'#[^\s"'()/*]*')\s*\)/iy;
  const parts: string[] = [];
  let from = 0;
  let at = 0;
  while (at < css.length) {
    const char = css[at]!;
    if (char === '/' && css[at + 1] === '*') {
      const end = css.indexOf('*/', at + 2);
      if (end < 0) reject('svg_not_well_formed');
      parts.push(css.slice(from, at), ' ');
      at = from = end + 2;
    } else if (char === '"' || char === "'") {
      let end = at + 1;
      for (; end < css.length && css[end] !== char; end++) {
        if (css[end] === '\n' || css[end] === '\r' || css[end] === '\f') {
          reject('svg_not_well_formed');
        }
        if (css[end] === '/' && css[end + 1] === '*') {
          reject('svg_external_reference');
        }
      }
      if (end >= css.length) reject('svg_not_well_formed');
      at = end + 1;
    } else if (char === 'u' || char === 'U') {
      fragment.lastIndex = at;
      if (fragment.test(css)) at = fragment.lastIndex;
      else if (css.slice(at, at + 4).toLowerCase() === 'url(') {
        reject('svg_external_reference');
      } else at += 1;
    } else {
      at += 1;
    }
  }
  parts.push(css.slice(from));
  const plain = parts.join('');
  if (/@import|image-set\s*\(|image\s*\(|src\s*\(/i.test(plain)) {
    reject('svg_external_reference');
  }
}

/** False when the attribute is harmless but must not reach the renderer. */
function checkAttribute(
  element: string,
  name: string,
  value: string,
  rasters: string[]
): boolean {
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
    if (target.startsWith('#') || target === '') return true;
    // A hyperlink draws nothing: accepted on <a> and removed.
    if (element === 'a' && /^(?:https?|mailto):/i.test(target)) return false;
    const header = DATA_RASTER.exec(target);
    if (!header) reject('svg_external_reference');
    rasters.push(target.slice(header[0].length).replace(/\s/g, ''));
    return true;
  }
  if (prefix === '' && (CSS_ATTRIBUTES.has(local) || /url\s*\(/i.test(value))) {
    checkCss(value);
  }
  return true;
}

function escapeXml(value: string, attribute: boolean): string {
  return value.replace(
    attribute ? /[&<>"\t\n\r]/g : /[&<>\r]/g,
    (char) => '&#' + char.charCodeAt(0) + ';'
  );
}

const DOCTYPE_OPEN =
  /<!DOCTYPE\s+svg(?:\s+(?:PUBLIC\s+(?:"[^"]*"|'[^']*')\s+|SYSTEM\s+)(?:"[^"]*"|'[^']*'))?\s*/y;
const ENTITY =
  /<!ENTITY\s+([A-Za-z_][\w.-]*)\s+(?:"([^"&%<]*)"|'([^'&%<]*)')\s*>/y;
const SPACE = /\s*/y;

/** Reads the DOCTYPE, collecting literal entities; returns where it ends. */
function readDoctype(
  source: string,
  at: number,
  entities: Map<string, string>
): number {
  DOCTYPE_OPEN.lastIndex = at;
  if (!DOCTYPE_OPEN.test(source)) reject('svg_entity_declaration');
  let next = DOCTYPE_OPEN.lastIndex;
  if (source[next] === '>') return next + 1;
  if (source[next] !== '[') reject('svg_entity_declaration');
  next += 1;
  for (;;) {
    SPACE.lastIndex = next;
    SPACE.test(source);
    next = SPACE.lastIndex;
    if (source[next] === ']') break;
    if (source.startsWith('<!--', next)) {
      const end = source.indexOf('-->', next + 4);
      if (end < 0) reject('svg_not_well_formed');
      next = end + 3;
      continue;
    }
    ENTITY.lastIndex = next;
    const declared = ENTITY.exec(source);
    if (!declared) reject('svg_entity_declaration');
    const name = declared[1]!;
    const value = declared[2] ?? declared[3]!;
    if (
      entities.size >= MAX_ENTITIES ||
      value.length > MAX_ENTITY_LENGTH ||
      entities.has(name) ||
      Object.hasOwn(PREDEFINED, name)
    ) {
      reject('svg_entity_declaration');
    }
    entities.set(name, value);
    next = ENTITY.lastIndex;
  }
  SPACE.lastIndex = next + 1;
  SPACE.test(source);
  if (source[SPACE.lastIndex] !== '>') reject('svg_entity_declaration');
  return SPACE.lastIndex + 1;
}

interface Element {
  tag: string;
  local: string;
  /** Inside a dropped subtree: parsed, never written out. */
  dropped: boolean;
  /** Text of a <style>, joined as the renderer joins it. */
  style: string[] | null;
  /** A <switch> that lost a foreignObject needs another child to show. */
  lostForeign: boolean;
  children: number;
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
  const open: Element[] = [];
  const output: string[] = [];
  const entities: Entities = { declared: new Map(), used: 0 };
  let elements = 0;
  let doctype = false;
  let rootClosed = false;
  let at = 0;

  const until = (terminator: string, from: number): number => {
    const end = source.indexOf(terminator, from);
    if (end < 0) reject('svg_not_well_formed');
    return end + terminator.length;
  };
  const addText = (text: string): void => {
    const element = open.at(-1)!;
    if (element.dropped) return;
    // Held back: a <style> is checked and written as one string at its end.
    if (element.style) element.style.push(text);
    else output.push(escapeXml(text, false));
  };
  const close = (element: Element): void => {
    if (open.length === 0) rootClosed = true;
    if (element.lostForeign && element.children === 0) {
      reject('svg_external_reference');
    }
    if (element.dropped) return;
    if (element.style) {
      const css = element.style.join('');
      checkCss(css);
      output.push(escapeXml(css, false));
    }
    output.push('</' + element.tag + '>');
  };

  while (at < source.length) {
    if (source[at] !== '<') {
      let end = source.indexOf('<', at);
      if (end < 0) end = source.length;
      const text = source.slice(at, end).replace(/\r\n?/g, '\n');
      if (open.length === 0) {
        if (text.trim() !== '') reject('svg_not_well_formed');
      } else {
        addText(decode(text, entities));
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
      addText(source.slice(at + 9, end - 3));
      at = end;
      continue;
    }
    if (source.startsWith('<!DOCTYPE', at)) {
      // Never written out: its entities are expanded here instead.
      if (elements > 0 || doctype) reject('svg_entity_declaration');
      doctype = true;
      at = readDoctype(source, at, entities.declared);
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
      const element = open.pop();
      if (!closed || !element || closed[1] !== element.tag) {
        reject('svg_not_well_formed');
      }
      close(element);
      at = match.lastIndex;
      continue;
    }

    NAME.lastIndex = at + 1;
    const tag = NAME.exec(source)?.[0];
    if (tag === undefined || rootClosed) reject('svg_not_well_formed');
    const local = tag.slice(tag.indexOf(':') + 1).toLowerCase();
    if (elements === 0 && local !== 'svg') reject('svg_not_well_formed');
    if (++elements > MAX_ELEMENTS) reject('svg_too_complex');
    const parent = open.at(-1);
    // Character data only: the renderer's reading of anything else is unknown.
    if (parent?.style) reject('svg_not_well_formed');
    let dropped = parent?.dropped === true;
    if (!dropped) {
      if (local === 'script' || local === 'handler' || local === 'listener') {
        reject('svg_script');
      }
      if (local === 'include' || local === 'iframe') {
        reject('svg_external_reference');
      }
      if (local === 'foreignobject') {
        // The renderer does not draw it. Inside <switch> there is a drawn
        // alternative (Illustrator); anywhere else content would vanish.
        if (parent?.local !== 'switch') reject('svg_external_reference');
        parent.lostForeign = true;
        dropped = true;
      } else if (parent) {
        parent.children += 1;
      }
    }
    if (!dropped) output.push('<' + tag);
    const names = new Set<string>();
    let next = NAME.lastIndex;
    for (;;) {
      ATTRIBUTE.lastIndex = next;
      const attribute = ATTRIBUTE.exec(source);
      if (!attribute) break;
      next = ATTRIBUTE.lastIndex;
      const name = attribute[1]!;
      if (names.has(name)) reject('svg_not_well_formed');
      names.add(name);
      if (dropped) continue;
      // XML attribute-value normalization, then references.
      const value = decode(
        (attribute[2] ?? attribute[3]!).replace(/\r\n|[\t\n\r]/g, ' '),
        entities
      );
      if (checkAttribute(local, name, value, rasters)) {
        output.push(' ' + name + '="' + escapeXml(value, true) + '"');
      }
    }
    const tagEnd = /\s*(\/?)>/y;
    tagEnd.lastIndex = next;
    const ending = tagEnd.exec(source);
    if (!ending) reject('svg_not_well_formed');
    const element: Element = {
      tag,
      local,
      dropped,
      style: local === 'style' && !dropped ? [] : null,
      lostForeign: false,
      children: 0,
    };
    if (!dropped) output.push('>');
    if (ending[1] === '') {
      open.push(element);
      if (open.length > MAX_DEPTH) reject('svg_too_complex');
    } else {
      close(element);
    }
    at = tagEnd.lastIndex;
  }
  if (!rootClosed || open.length > 0) reject('svg_not_well_formed');

  return { text: output.join(''), rasters };
}
