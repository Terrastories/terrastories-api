/**
 * Fail-closed check of an untrusted SVG before the offline migration renders
 * it. A small strict XML reader: anything it does not understand, or that could
 * execute or reach outside the file, rejects the whole image (the original
 * stays archived). The renderer never sees the source bytes, only the checked
 * tree written out again, so the two cannot read the document differently.
 * Every step is linear in the input; it runs inside the killable render child.
 *
 * Constructs the renderer (librsvg) silently skips or misdraws are refused too:
 * a PNG with part of the drawing missing must not count as converted.
 */
import { gunzipSync } from 'node:zlib';

export type SvgRejection =
  | 'svg_not_utf8'
  | 'svg_not_well_formed'
  | 'svg_entity_declaration'
  | 'svg_script'
  | 'svg_external_reference'
  | 'svg_too_complex'
  | 'svg_unsupported_content';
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
/** Largest .svgz content; the compressed file has the same cap. */
const MAX_INFLATED_BYTES = 10 * 1024 * 1024;

export interface CheckedSvg {
  /**
   * The checked tree written out again: what the renderer is given. Embedded
   * images are written from `images`, in the order of `rasters`.
   */
  text(images?: string[]): string;
  /** Base64 payloads of embedded raster images, for the caller to re-encode. */
  rasters: string[];
  /** Code points drawn as text, for the caller to check against the fonts. */
  characters: Set<number>;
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
  'color',
  'stop-color',
  'flood-color',
  'lighting-color',
]);
/** Not drawn by the renderer, or only in a state a still image cannot show. */
const UNSUPPORTED_ELEMENTS = new Set([
  'textpath',
  'tref',
  'altglyph',
  'animate',
  'animatecolor',
  'animatemotion',
  'animatetransform',
  'set',
]);
const DRAWN_ELEMENTS = new Set([
  'circle',
  'ellipse',
  'image',
  'line',
  'path',
  'polygon',
  'polyline',
  'rect',
  'text',
  'use',
]);
/** Their content is only drawn where something else refers to it. */
const DEFINITION_ELEMENTS = new Set([
  'clippath',
  'defs',
  'marker',
  'mask',
  'pattern',
  'symbol',
]);
const CONDITIONAL_ATTRIBUTES = [
  'requiredExtensions',
  'requiredFeatures',
  'systemLanguage',
];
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
function checkCss(css: string): string {
  // Escapes could spell url( or @import in ways this check cannot see.
  if (css.includes('\\')) reject('svg_external_reference');
  // A url token has its own rules ("/*" is not a comment inside it), so only
  // the one plain form is accepted and it is consumed whole.
  const fragment =
    /url\(\s*(?:#[^\s"'()/*]*|"#[^\s"'()/*]*"|'#[^\s"'()/*]*')\s*\)/iy;
  const parts: string[] = [];
  let from = 0;
  let at = 0;
  let depth = 0;
  let prelude = 0;
  let atRule = false;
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
      if (char === '{') {
        if (depth === 0) atRule = css.slice(prelude, at).includes('@');
        // Nested rules are dropped by the renderer.
        else if (!atRule) reject('svg_unsupported_content');
        depth += 1;
      } else if (char === '}') {
        depth -= 1;
        if (depth === 0) prelude = at + 1;
      } else if (char === ';' && depth === 0) {
        prelude = at + 1;
      }
      at += 1;
    }
  }
  parts.push(css.slice(from));
  const plain = parts.join('');
  if (/@import|image-set\s*\(|image\s*\(|src\s*\(/i.test(plain)) {
    reject('svg_external_reference');
  }
  // Ignored by the renderer, so what they style would be lost or misplaced.
  // `d:` sets a path's shape from CSS.
  if (
    /var\s*\(|calc\s*\(|@(?:media|supports|container|layer)|transform-origin/i.test(
      plain
    ) ||
    /(?:^|[{;])\s*d\s*:/i.test(plain)
  ) {
    reject('svg_unsupported_content');
  }
  return plain;
}

/** A background the renderer does not paint; browsers do on the root. */
function paintsBackground(declarations: string): boolean {
  return /(?:^|;)\s*background(?:-color|-image)?\s*:(?!\s*(?:none|transparent)\s*(?:!\s*important\s*)?(?:;|$))/i.test(
    declarations
  );
}

/** Refuses a style sheet rule that gives the root a background. */
function checkRootRules(css: string): void {
  // Split, not one regex over the sheet: stays linear.
  for (const rule of css.split('}')) {
    const brace = rule.lastIndexOf('{');
    if (
      brace >= 0 &&
      /(?:^|[\s,>{])(?:svg|:root)(?![\w-])/i.test(rule.slice(0, brace)) &&
      paintsBackground(rule.slice(brace + 1))
    ) {
      reject('svg_unsupported_content');
    }
  }
}

/** A base64 payload as a renderer reads it: percent-decoded, no whitespace. */
function rasterPayload(raw: string): string {
  const payload = raw
    .replace(/%([0-9a-f]{2})/gi, (_match, hex: string) =>
      String.fromCharCode(parseInt(hex, 16))
    )
    .replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) reject('svg_not_well_formed');
  return payload;
}

/**
 * What to write for an attribute: its value, nothing (harmless but kept from
 * the renderer), or the embedded image to re-encode.
 */
function checkAttribute(
  element: string,
  name: string,
  value: string,
  root: boolean
): 'keep' | 'omit' | { raster: string } {
  const colon = name.indexOf(':');
  const prefix = colon < 0 ? '' : name.slice(0, colon);
  const local = name.slice(colon + 1).toLowerCase();
  if (prefix === '' && local.startsWith('on')) reject('svg_script');
  if (name === 'xml:base') reject('svg_external_reference');
  if (local === 'transform-origin') reject('svg_unsupported_content');
  if (local === 'href' || local === 'src') {
    const target = value.trim();
    if (/^(?:java|vb)script:/i.test(target.replace(/\s/g, ''))) {
      reject('svg_script');
    }
    if (target.startsWith('#') || target === '') return 'keep';
    // A hyperlink draws nothing: accepted on <a> and removed.
    if (element === 'a' && /^(?:https?|mailto):/i.test(target)) return 'omit';
    const header = DATA_RASTER.exec(target);
    if (!header) reject('svg_external_reference');
    return { raster: rasterPayload(target.slice(header[0].length)) };
  }
  // A size the renderer does not compute.
  if (/calc\s*\(/i.test(value)) reject('svg_unsupported_content');
  // Whatever the prefix: the renderer may match on the local name alone.
  if (CSS_ATTRIBUTES.has(local) || /url\s*\(/i.test(value)) {
    const css = checkCss(value);
    if (root && local === 'style' && paintsBackground(css)) {
      reject('svg_unsupported_content');
    }
  }
  return 'keep';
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
  /** Whether this element or a descendant puts something on the canvas. */
  draws: boolean;
  /** Carries a test the renderer may fail, hiding the element. */
  conditional: boolean;
  /** <switch>: whether the child it would show draws anything. */
  shown: boolean | null;
  inText: boolean;
  hasText: boolean;
}

/** UTF-8 (with or without BOM), UTF-16 with BOM, declared Latin-1, or gzip. */
function decodeDocument(bytes: Uint8Array): { text: string; utf16: boolean } {
  let data = bytes;
  if (data[0] === 0x1f && data[1] === 0x8b) {
    try {
      data = gunzipSync(data, { maxOutputLength: MAX_INFLATED_BYTES });
    } catch (error) {
      reject(
        (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE'
          ? 'svg_too_complex'
          : 'svg_not_well_formed'
      );
    }
  }
  const utf16 =
    data[0] === 0xff && data[1] === 0xfe
      ? 'utf-16le'
      : data[0] === 0xfe && data[1] === 0xff
        ? 'utf-16be'
        : null;
  const head = Buffer.from(data.subarray(0, 200)).toString('latin1');
  const latin =
    /^<\?xml\s[^>]*encoding\s*=\s*["'](?:iso-8859-1|windows-1252)["']/i.test(
      head
    );
  try {
    const encoding = utf16 ?? (latin ? 'windows-1252' : 'utf-8');
    const text = new TextDecoder(encoding, { fatal: true }).decode(data);
    if (text.includes('\0')) reject('svg_not_utf8');
    return { text, utf16: utf16 !== null };
  } catch (error) {
    if (error instanceof SvgRejected) throw error;
    return reject('svg_not_utf8');
  }
}

export function checkSvg(bytes: Uint8Array): CheckedSvg {
  const { text: source, utf16 } = decodeDocument(bytes);

  const rasters: string[] = [];
  const images: number[] = [];
  const characters = new Set<number>();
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
    if (/\S/.test(text)) element.hasText = true;
    if (element.inText) {
      for (const char of text) characters.add(char.codePointAt(0)!);
    }
    // Held back: a <style> is checked and written as one string at its end.
    if (element.style) element.style.push(text);
    else output.push(escapeXml(text, false));
  };
  const close = (element: Element): void => {
    if (open.length === 0) rootClosed = true;
    if (element.lostForeign && element.shown !== true) {
      reject('svg_external_reference');
    }
    if (element.dropped) return;
    // Flowed text is not drawn.
    if (element.local === 'flowroot' && element.hasText) {
      reject('svg_unsupported_content');
    }
    const parent = open.at(-1);
    if (parent && !DEFINITION_ELEMENTS.has(element.local)) {
      parent.draws ||= element.draws;
      parent.hasText ||= element.hasText;
      // <switch> shows its first child whose conditions pass.
      if (
        parent.local === 'switch' &&
        parent.shown === null &&
        !element.conditional &&
        element.local !== 'title' &&
        element.local !== 'desc'
      ) {
        parent.shown = element.draws;
      }
    }
    if (element.style) {
      const css = element.style.join('');
      checkRootRules(checkCss(css));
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
      if (
        encoding !== undefined &&
        !(
          utf16
            ? /^utf-16(le|be)?$/i
            : /^(utf-8|us-ascii|iso-8859-1|windows-1252)$/i
        ).test(encoding)
      ) {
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
    // Never drawn, and large enough in Illustrator files to matter.
    let dropped =
      parent?.dropped === true || local === 'metadata' || tag === 'i:pgf';
    const foreign = !dropped && local === 'foreignobject';
    let extensions = false;
    if (!dropped) {
      if (local === 'script' || local === 'handler' || local === 'listener') {
        reject('svg_script');
      }
      if (local === 'include' || local === 'iframe') {
        reject('svg_external_reference');
      }
      if (UNSUPPORTED_ELEMENTS.has(local)) reject('svg_unsupported_content');
      if (foreign) {
        // The renderer does not draw it. Browsers skip it too only when it
        // requires an extension (Illustrator): then the <switch> alternative
        // is what everyone sees. draw.io's is the visible label itself, and
        // its alternative a placeholder.
        if (parent?.local !== 'switch') reject('svg_external_reference');
        parent.lostForeign = true;
        dropped = true;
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
      if (foreign && name === 'requiredExtensions') {
        const required = decode(attribute[2] ?? attribute[3]!, entities);
        extensions = required.trim() !== '';
      }
      if (dropped) continue;
      // XML attribute-value normalization, then references.
      const value = decode(
        (attribute[2] ?? attribute[3]!).replace(/\r\n|[\t\n\r]/g, ' '),
        entities
      );
      const written = checkAttribute(local, name, value, !parent);
      if (written === 'omit') continue;
      output.push(' ' + name + '="');
      if (written === 'keep') {
        output.push(escapeXml(value, true));
      } else {
        rasters.push(written.raster);
        images.push(output.length);
        output.push('');
      }
      output.push('"');
    }
    if (foreign && !extensions) reject('svg_external_reference');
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
      draws: DRAWN_ELEMENTS.has(local),
      conditional: CONDITIONAL_ATTRIBUTES.some((name) => names.has(name)),
      shown: null,
      inText: local === 'text' || parent?.inText === true,
      hasText: false,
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

  return {
    text: (replacements = []) => {
      images.forEach((index, n) => {
        output[index] = replacements[n] ?? '';
      });
      return output.join('');
    },
    rasters,
    characters,
  };
}
