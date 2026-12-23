/**
 * Offline converter for legacy SVG and MPEG media: hostile inputs, limits and
 * verified, reproducible output.
 */
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  convertMedia,
  detectFfmpeg,
  ffmpegArguments,
  type ConversionOptions,
} from '../../src/migration/v2/convert.js';
import type {
  ConversionOutcome,
  ConvertibleType,
} from '../../src/migration/v2/conversion-policy.js';
import { checkSvg, SvgRejected } from '../../src/migration/v2/svg-policy.js';
import {
  generateMpeg,
  hasCommand,
  hasFfmpeg,
  ILLUSTRATOR_SVG,
  INKSCAPE_SVG,
  SMALL_SVG,
} from './media-fixtures.js';
import { isIntactProgramStream } from '../../src/migration/v2/mpeg-structure.js';

// CI must run these: only a developer machine without ffmpeg may skip them.
const describeFfmpeg = hasFfmpeg() || process.env.CI ? describe : describe.skip;

let work: string;
let counter = 0;

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'media-convert-'));
});

async function convert(
  body: string | Buffer,
  type: ConvertibleType,
  options: ConversionOptions = {}
): Promise<ConversionOutcome> {
  const path = join(work, 'source-' + counter);
  await writeFile(path, body);
  const result = await convertMedia(
    [{ blobId: '1', type, path }],
    join(work, 'staging-' + counter++),
    options
  );
  return result.get('1')!;
}

const svg = (inner: string): string =>
  '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="10" height="10">' +
  inner +
  '</svg>';

describe('SVG to PNG', () => {
  it('scales a small viewBox up, keeps transparency and reports dimensions', async () => {
    const outcome = await convert(SMALL_SVG, 'image/svg+xml');
    expect(outcome).toMatchObject({
      ok: true,
      mimeType: 'image/png',
      tool: 'sharp',
      metadata: { width: 1024, height: 512 },
    });
    if (!outcome.ok) return;
    const bytes = await readFile(outcome.path);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      outcome.sha256
    );
    expect(bytes.length).toBe(outcome.byteSize);
    const { data, info } = await sharp(bytes)
      .raw()
      .toBuffer({ resolveWithObject: true });
    const alphaAt = (x: number): number =>
      data[(256 * info.width + x) * info.channels + 3]!;
    expect(alphaAt(100)).toBe(255);
    expect(alphaAt(900)).toBe(0);
  });

  it('accepts a DTD without an internal subset, fragments and a small embedded raster', async () => {
    const pixel = (
      await sharp({
        create: { width: 2, height: 2, channels: 4, background: '#00f' },
      })
        .png()
        .toBuffer()
    ).toString('base64');
    const outcome = await convert(
      '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n' +
        svg(
          '<defs><linearGradient id="g"/></defs><rect width="5" height="5" fill="url(#g)"/><use xlink:href="#g"/><image width="2" height="2" xlink:href="data:image/png;base64,' +
            pixel +
            '"/>'
        ),
      'image/svg+xml'
    );
    expect(outcome).toMatchObject({ ok: true });
  });

  const entityBomb =
    '<!DOCTYPE svg [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">]>' +
    svg('<text>&b;</text>');

  it.each([
    ['an entity bomb', entityBomb, 'svg_entity_declaration'],
    [
      'an external entity',
      '<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]>' +
        svg('<text>&x;</text>'),
      'svg_entity_declaration',
    ],
    ['an undeclared entity', svg('<text>&x;</text>'), 'svg_entity_declaration'],
    ['a script', svg('<script>alert(1)</script>'), 'svg_script'],
    ['a namespaced script', svg('<s:script/>'), 'svg_script'],
    ['an event handler', svg('<rect onload="alert(1)"/>'), 'svg_script'],
    [
      'a javascript link',
      svg('<a href="java&#10;script:alert(1)"/>'),
      'svg_script',
    ],
    [
      'a file reference',
      svg('<image xlink:href="file:///etc/passwd"/>'),
      'svg_external_reference',
    ],
    [
      'an entity-encoded file reference',
      svg('<image href="&#102;ile:///etc/passwd"/>'),
      'svg_external_reference',
    ],
    [
      'a relative reference',
      svg('<image href="other.png"/>'),
      'svg_external_reference',
    ],
    [
      'a remote paint server',
      svg('<rect fill="url(https://example.org/a#g)"/>'),
      'svg_external_reference',
    ],
    [
      'a stylesheet import',
      svg('<style>@import "https://example.org/a.css";</style>'),
      'svg_external_reference',
    ],
    [
      'an escaped CSS url',
      svg('<style>rect{fill:u\\72l(file:///x)}</style>'),
      'svg_external_reference',
    ],
    [
      'a CDATA CSS url',
      svg('<style><![CDATA[rect{fill:url("file:///x")}]]></style>'),
      'svg_external_reference',
    ],
    [
      'an xml-stylesheet',
      '<?xml-stylesheet href="a.css"?>' + svg(''),
      'svg_external_reference',
    ],
    ['an XInclude', svg('<xi:include href="#a"/>'), 'svg_external_reference'],
    [
      'a foreignObject outside <switch>',
      svg('<foreignObject/>'),
      'svg_external_reference',
    ],
    [
      'a <switch> whose only child is a foreignObject',
      svg(
        '<switch><foreignObject requiredExtensions="http://ns.adobe.com/AdobeIllustrator/10.0/"><p>text</p></foreignObject></switch>'
      ),
      'svg_external_reference',
    ],
    [
      'an @import split by a comment node',
      svg('<style>@im<!-- -->port "data:text/css;base64,AAAA";</style>'),
      'svg_external_reference',
    ],
    [
      'a url() split by CDATA sections',
      svg('<style>rect{fill:u<![CDATA[rl(file:///x)}]]></style>'),
      'svg_external_reference',
    ],
    [
      'a comment opener hidden in strings',
      svg(
        '<rect style=\'font-family:"/*";fill:url(data:image/svg+xml;base64,PHN2Zy8+#g);font-family:"*/"\'/>'
      ),
      'svg_external_reference',
    ],
    [
      'a comment opener inside a url fragment',
      svg('<style>a{fill:url(#/*)} @import "data:text/css,x"; /* */</style>'),
      'svg_external_reference',
    ],
    [
      'an element inside <style>',
      svg('<style><g/></style>'),
      'svg_not_well_formed',
    ],
    [
      'an unterminated CSS comment',
      svg('<style>rect{} /* </style>'),
      'svg_not_well_formed',
    ],
    [
      'a parameter entity',
      '<!DOCTYPE svg [<!ENTITY % p "x">]>' + svg(''),
      'svg_entity_declaration',
    ],
    [
      'an oversized entity',
      '<!DOCTYPE svg [<!ENTITY a "' + 'a'.repeat(201) + '">]>' + svg(''),
      'svg_entity_declaration',
    ],
    [
      'an entity used too often',
      '<!DOCTYPE svg [<!ENTITY a "aaaa">]>' +
        svg('<text>' + '&a;'.repeat(1001) + '</text>'),
      'svg_too_complex',
    ],
    [
      'an entity smuggling a reference',
      '<!DOCTYPE svg [<!ENTITY u "file:///etc/passwd">]>' +
        svg('<image href="&u;"/>'),
      'svg_external_reference',
    ],
    [
      'a remote href outside <a>',
      svg('<use href="https://example.org/a.svg#b"/>'),
      'svg_external_reference',
    ],
    [
      'a nested SVG data URI',
      svg('<image href="data:image/svg+xml;base64,PHN2Zy8+"/>'),
      'svg_external_reference',
    ],
    ['another root element', '<html/>', 'svg_not_well_formed'],
    ['a truncated document', '<svg><g>', 'svg_not_well_formed'],
    [
      'bytes that are not UTF-8',
      Buffer.from([0x3c, 0x73, 0x76, 0x67, 0xc3, 0x28]),
      'svg_not_utf8',
    ],
    ['a drawing with nothing visible', svg(''), 'svg_blank'],
    [
      'an @media rule',
      svg('<style>@media screen{rect{fill:red}}</style><rect/>'),
      'svg_unsupported_content',
    ],
    [
      'a CSS variable',
      svg('<rect style="fill:var(--c)"/>'),
      'svg_unsupported_content',
    ],
    [
      'nested CSS rules',
      svg('<style>g{rect{fill:red}}</style>'),
      'svg_unsupported_content',
    ],
    [
      'transform-origin',
      svg('<rect transform="scale(.5)" transform-origin="5 5"/>'),
      'svg_unsupported_content',
    ],
    [
      'text on a path',
      svg('<text><textPath href="#p">Hi</textPath></text>'),
      'svg_unsupported_content',
    ],
    [
      'an animation',
      svg('<rect width="5" height="5"><animate attributeName="x"/></rect>'),
      'svg_unsupported_content',
    ],
    [
      'flowed text',
      svg('<flowRoot><flowPara>Hi</flowPara></flowRoot>'),
      'svg_unsupported_content',
    ],
    [
      'a <switch> fallback that draws nothing',
      svg(
        '<switch><foreignObject requiredExtensions="http://ns.adobe.com/AdobeIllustrator/10.0/"/><title>t</title><g/></switch>'
      ),
      'svg_external_reference',
    ],
    [
      'a <switch> fallback behind a condition',
      svg(
        '<switch><foreignObject requiredExtensions="http://ns.adobe.com/AdobeIllustrator/10.0/"/><g systemLanguage="fr"><rect width="5" height="5"/></g></switch>'
      ),
      'svg_external_reference',
    ],
    [
      'a draw.io label with a placeholder fallback',
      svg(
        '<g><switch><foreignObject pointer-events="none" width="100%" height="100%" requiredFeatures="http://www.w3.org/TR/SVG11/feature#Extensibility"><div xmlns="http://www.w3.org/1999/xhtml">Upper river communities</div></foreignObject><text x="5" y="5">[Not supported by viewer]</text></switch></g>'
      ),
      'svg_external_reference',
    ],
    [
      'a foreignObject with an empty requiredExtensions',
      svg(
        '<switch><foreignObject requiredExtensions=" "/><rect width="5" height="5"/></switch>'
      ),
      'svg_external_reference',
    ],
    [
      'calc() as a size',
      svg('<rect width="calc(5px + 5px)" height="5"/>'),
      'svg_unsupported_content',
    ],
    [
      'calc() in CSS',
      svg('<style>rect{width:calc(5px)}</style><rect/>'),
      'svg_unsupported_content',
    ],
    [
      'a path shape set by CSS',
      svg('<path style="fill:red; d:path(\'M0 0H5V5z\')"/>'),
      'svg_unsupported_content',
    ],
    [
      'a background on the root element',
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" style="background-color: #fff"><rect width="5" height="5"/></svg>',
      'svg_unsupported_content',
    ],
    [
      'a background on the root by style sheet',
      svg('<style>svg{background:red}</style><rect width="5" height="5"/>'),
      'svg_unsupported_content',
    ],
    [
      'a background through the selector .bg',
      svg(
        '<style>.bg{fill:red;background-color:red}</style><rect id="page" class="bg" width="5" height="5"/>'
      ),
      'svg_unsupported_content',
    ],
    [
      'a background through the selector #page',
      svg(
        '<style>#page{fill:red;background-color:red}</style><rect id="page" class="bg" width="5" height="5"/>'
      ),
      'svg_unsupported_content',
    ],
    [
      'a background through the selector *',
      svg(
        '<style>*{fill:red;background-color:red}</style><rect id="page" class="bg" width="5" height="5"/>'
      ),
      'svg_unsupported_content',
    ],
    [
      'a background through the selector svg.bg',
      svg(
        '<style>svg.bg{fill:red;background-color:red}</style><rect id="page" class="bg" width="5" height="5"/>'
      ),
      'svg_unsupported_content',
    ],
    [
      'a background through the selector rect, .bg',
      svg(
        '<style>rect, .bg{fill:red;background-color:red}</style><rect id="page" class="bg" width="5" height="5"/>'
      ),
      'svg_unsupported_content',
    ],
    [
      'a foreignObject that requires XHTML, which browsers support',
      svg(
        '<switch><foreignObject requiredExtensions="http://www.w3.org/1999/xhtml"/><rect width="5" height="5"/></switch>'
      ),
      'svg_external_reference',
    ],
    [
      'a prefixed paint server',
      svg('<rect xmlns:x="urn:x" x:fill="url(file:///x)"/>'),
      'svg_external_reference',
    ],
    [
      'huge dimensions',
      '<svg xmlns="http://www.w3.org/2000/svg" width="100000" height="100000"/>',
      'dimensions_too_large',
    ],
    [
      'too deep a tree',
      svg('<g>'.repeat(300) + '</g>'.repeat(300)),
      'svg_too_complex',
    ],
  ])('refuses %s', async (_name, body, reason) => {
    expect(await convert(body, 'image/svg+xml')).toEqual({ ok: false, reason });
  });

  it.each([
    ['Inkscape', INKSCAPE_SVG],
    ['Illustrator', ILLUSTRATOR_SVG],
  ])('converts a real-world %s export', async (_name, body) => {
    const outcome = await convert(body, 'image/svg+xml');
    expect(outcome).toMatchObject({ ok: true });
    if (!outcome.ok) return;
    // The drawn red square is in the picture (left half, mid height).
    const { data, info } = await sharp(await readFile(outcome.path))
      .raw()
      .toBuffer({ resolveWithObject: true });
    const at =
      (Math.floor(info.height / 4) * info.width + Math.floor(info.width / 4)) *
      info.channels;
    expect([...data.subarray(at, at + 4)]).toEqual([255, 0, 0, 255]);
  });

  it('hands the renderer the checked tree, not the source bytes', () => {
    const text = checkSvg(Buffer.from(ILLUSTRATOR_SVG)).text();
    for (const gone of [
      'DOCTYPE',
      'ENTITY',
      'foreignObject',
      'CDATA',
      '<!--',
    ]) {
      expect(text).not.toContain(gone);
    }
    expect(text).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(checkSvg(Buffer.from(INKSCAPE_SVG)).text()).not.toContain(
      'https://example.org/river'
    );
  });

  // 4-8 MiB each: quadratic scanning takes hours here, linear well under this.
  it.each([
    ['unterminated comments', '<style>' + '/* '.repeat(2_000_000) + '</style>'],
    ['many comments', '<style>' + '/**/'.repeat(1_500_000) + '</style>'],
    ['many unclosed urls', '<style>' + 'url( '.repeat(1_000_000) + '</style>'],
    ['ampersands', '<text>' + '&'.repeat(5_000_000) + '</text>'],
    ['spaces in a tag', '<rect' + ' '.repeat(5_000_000) + '</rect>'],
    [
      'chunks under a huge style tag name',
      '<' + 'a'.repeat(3_000_000) + ':style>' + '<!---->x'.repeat(500_000),
    ],
  ])(
    'checks multi-megabyte %s in linear time',
    (_name, inner) => {
      const input = Buffer.from(svg(inner));
      expect(input.length).toBeGreaterThan(4_000_000);
      const started = performance.now();
      try {
        checkSvg(input);
      } catch (error) {
        expect(error).toBeInstanceOf(SvgRejected);
      }
      // Generous for a loaded runner; the quadratic scan took hours here.
      expect(performance.now() - started).toBeLessThan(20_000);
    },
    60_000
  );

  it.skipIf(!hasCommand('prlimit'))(
    'limits the memory of the render process',
    async () => {
      expect(
        await convert(SMALL_SVG, 'image/svg+xml', {
          // Far below what any Node needs; the short deadline ends a start
          // that hangs instead of failing.
          limits: {
            svgMemoryBytes: 8 * 1024 * 1024,
            svgTimeoutMs: 20_000,
          },
        })
      ).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/^conversion_(failed|timeout)$/),
      });
    }
  );

  /** A 20x20 drawing filled by one embedded image. */
  const embedded = (type: string, payload: string): string =>
    '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><image width="20" height="20" href="data:' +
    type +
    ';base64,' +
    payload +
    '"/></svg>';
  const redImage = (
    format: 'png' | 'jpeg' | 'gif' | 'webp',
    side = 20
  ): Promise<Buffer> =>
    sharp({
      create: {
        width: side,
        height: side,
        channels: 3,
        background: '#ff0000',
      },
    })
      .toFormat(format)
      .toBuffer();
  const centre = async (outcome: ConversionOutcome): Promise<number[]> => {
    if (!outcome.ok) throw new Error('not converted: ' + outcome.reason);
    const { data, info } = await sharp(await readFile(outcome.path))
      .raw()
      .toBuffer({ resolveWithObject: true });
    const at =
      (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) *
      info.channels;
    return [...data.subarray(at, at + 4)];
  };
  const expectRed = (pixel: number[]): void => {
    expect(pixel[0]).toBeGreaterThan(240);
    expect(pixel[1]).toBeLessThan(15);
    expect(pixel[2]).toBeLessThan(15);
    expect(pixel[3]).toBe(255);
  };

  it.each([
    ['PNG', 'image/png', 'png'],
    ['JPEG', 'image/jpeg', 'jpeg'],
    ['GIF', 'image/gif', 'gif'],
    ['WebP', 'image/webp', 'webp'],
    ['PNG labelled as JPEG', 'image/jpeg', 'png'],
  ] as const)('draws an embedded %s', async (_name, type, format) => {
    const payload = (await redImage(format)).toString('base64');
    expectRed(
      await centre(await convert(embedded(type, payload), 'image/svg+xml'))
    );
  });

  it('draws a large embedded photo and a percent-encoded payload', async () => {
    // A small JPEG that is far over libxml's attribute limit once it is PNG.
    const noise = await sharp({
      create: {
        width: 2000,
        height: 2000,
        channels: 3,
        background: '#000',
        noise: { type: 'gaussian', mean: 128, sigma: 60 },
      },
    })
      .jpeg()
      .toBuffer();
    expect(noise.length).toBeLessThan(5_000_000);
    expect((await sharp(noise).png().toBuffer()).length).toBeGreaterThan(
      8_000_000
    );
    expect(
      await convert(
        embedded('image/jpeg', noise.toString('base64')),
        'image/svg+xml'
      )
    ).toMatchObject({ ok: true });
    const encoded = (await redImage('png'))
      .toString('base64')
      .replace(/\+/g, '%2B')
      .replace(/=/g, '%3D');
    expectRed(
      await centre(
        await convert(embedded('image/png', '%0A' + encoded), 'image/svg+xml')
      )
    );
  });

  it.each(['png', 'jpeg', 'gif', 'webp'] as const)(
    'refuses a truncated embedded %s',
    async (format) => {
      const whole = await sharp({
        create: {
          width: 64,
          height: 64,
          channels: 3,
          background: '#000',
          noise: { type: 'gaussian', mean: 128, sigma: 60 },
        },
      })
        .toFormat(format)
        .toBuffer();
      const cut = whole.subarray(0, Math.floor(whole.length * 0.6));
      expect(
        await convert(
          embedded('image/' + format, cut.toString('base64')),
          'image/svg+xml'
        )
      ).toEqual({ ok: false, reason: 'svg_embedded_image' });
    }
  );

  it('counts the pixels the renderer would see behind percent encoding', async () => {
    // Base64 skips '%', so a decoder that does not percent-decode reads a
    // different image than the renderer.
    const big = (await redImage('jpeg', 5000)).toString('base64');
    const disguised = [...big.slice(0, 400)]
      .map((c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0'))
      .join('');
    expect(
      await convert(
        embedded('image/jpeg', disguised + big.slice(400)),
        'image/svg+xml'
      )
    ).toEqual({ ok: false, reason: 'dimensions_too_large' });
  });

  const R = '<rect width="20" height="20" fill="#ff0000"/>';
  const wrap = (inner: string): string =>
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="20" height="20">' +
    inner +
    '</svg>';
  const latin1 = Buffer.from(
    '<?xml version="1.0" encoding="ISO-8859-1"?>' +
      wrap('<title>R' + String.fromCharCode(0xed) + 'o</title>' + R),
    'latin1'
  );

  it.each([
    ['a UTF-8 BOM', String.fromCharCode(0xfeff) + wrap(R)],
    [
      'UTF-16',
      Buffer.from(
        String.fromCharCode(0xfeff) +
          '<?xml version="1.0" encoding="UTF-16"?>' +
          wrap(R),
        'utf16le'
      ),
    ],
    ['declared Latin-1', latin1],
    ['.svgz content', gzipSync(wrap(R))],
    [
      'a nested <svg>',
      wrap(
        '<svg width="20" height="20" viewBox="0 0 2 2"><rect width="2" height="2" fill="#f00"/></svg>'
      ),
    ],
    [
      '<use> of a symbol',
      wrap(
        '<defs><symbol id="s" viewBox="0 0 20 20">' +
          R +
          '</symbol></defs><use xlink:href="#s" width="20" height="20"/>'
      ),
    ],
    [
      'an inherited gradient',
      wrap(
        '<defs><linearGradient id="a"><stop offset="0" stop-color="#f00"/></linearGradient><linearGradient id="b" xlink:href="#a"/></defs><rect width="20" height="20" fill="url(#b)"/>'
      ),
    ],
    [
      'a clip path',
      wrap(
        '<clipPath id="c">' +
          R +
          '</clipPath><g clip-path="url(#c)">' +
          R +
          '</g>'
      ),
    ],
    [
      'CSS classes',
      wrap(
        '<style type="text/css">.st0{fill:#FF0000;}</style><rect class="st0" width="20" height="20"/>'
      ),
    ],
    [
      'harmless background declarations',
      wrap(
        '<style>svg{enable-background:new 0 0 20 20;background:none}.a{background-color:transparent !important}*{background-image:none}</style>' +
          R
      ),
    ],
    [
      'metadata larger than it draws',
      wrap('<metadata><anything/></metadata>' + R),
    ],
  ])('draws a file with %s', async (_name, body) => {
    expectRed(await centre(await convert(body, 'image/svg+xml')));
  });

  it('draws the href image, as a browser does, when xlink:href differs', async () => {
    const blue = await sharp({
      create: { width: 2, height: 2, channels: 3, background: '#0000ff' },
    })
      .png()
      .toBuffer();
    const red = await redImage('png', 2);
    const pixel = await centre(
      await convert(
        wrap(
          '<image width="20" height="20" xlink:href="data:image/png;base64,' +
            blue.toString('base64') +
            '" href="data:image/png;base64,' +
            red.toString('base64') +
            '"/>'
        ),
        'image/svg+xml'
      )
    );
    expectRed(pixel);
  });

  // The check needs fontconfig's fc-list.
  it.skipIf(!hasCommand('fc-list'))(
    'refuses text that no installed font can draw',
    async () => {
      expect(
        await convert(
          wrap(R + '<text>' + String.fromCodePoint(0x10fffd) + '</text>'),
          'image/svg+xml'
        )
      ).toEqual({ ok: false, reason: 'svg_missing_font' });
      expect(
        await convert(wrap(R + '<text>Hi</text>'), 'image/svg+xml')
      ).toMatchObject({ ok: true });
    }
  );

  it('refuses drawn text when fonts cannot be checked', async () => {
    const bin = join(work, 'no-fc-list');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'fc-list'), '#!/bin/sh\nexit 127\n');
    await chmod(join(bin, 'fc-list'), 0o700);
    const path = process.env.PATH;
    process.env.PATH = bin + delimiter + path;
    try {
      expect(
        await convert(wrap(R + '<text>Hi</text>'), 'image/svg+xml')
      ).toEqual({ ok: false, reason: 'svg_fonts_unchecked' });
      // Without text there is nothing to check.
      expect(await convert(wrap(R), 'image/svg+xml')).toMatchObject({
        ok: true,
      });
    } finally {
      process.env.PATH = path;
    }
  });

  it('enforces the input byte limit and the deadline', async () => {
    expect(
      await convert(SMALL_SVG, 'image/svg+xml', {
        limits: { svgInputBytes: 10 },
      })
    ).toEqual({ ok: false, reason: 'input_too_large' });
    expect(
      await convert(SMALL_SVG, 'image/svg+xml', {
        limits: { svgTimeoutMs: 1 },
      })
    ).toEqual({ ok: false, reason: 'conversion_timeout' });
  });
});

describe('MPEG without ffmpeg', () => {
  it('reports ffmpeg_unavailable instead of dropping the file', async () => {
    expect(
      await convert('not inspected', 'video/mpeg', {
        ffmpegPath: join(work, 'no-such-ffmpeg'),
      })
    ).toEqual({ ok: false, reason: 'ffmpeg_unavailable' });
  });
});

describeFfmpeg('MPEG to WebM', () => {
  let mpeg: Buffer;
  beforeAll(() => {
    mpeg = generateMpeg();
  });

  it('has the required ffmpeg build', async () => {
    expect(await detectFfmpeg()).not.toBeNull();
  });

  it('confines ffmpeg to local files and the MPEG demuxer', () => {
    const args = ffmpegArguments('/in', '/out', 10);
    const input = args.indexOf('-i');
    for (const [flag, value] of [
      ['-protocol_whitelist', 'file'],
      ['-f', 'mpeg'],
    ]) {
      const at = args.indexOf(flag!);
      expect(at).toBeGreaterThan(-1);
      expect(at).toBeLessThan(input);
      expect(args[at + 1]).toBe(value);
    }
    expect(args).toContain('-nostdin');
  });

  it('produces verified, reproducible VP9/Opus without the source tags', async () => {
    const first = await convert(mpeg, 'video/mpeg');
    const second = await convert(mpeg, 'video/mpeg');
    expect(first).toMatchObject({
      ok: true,
      mimeType: 'video/webm',
      tool: 'ffmpeg',
      metadata: { width: 64, height: 48 },
    });
    if (!first.ok || !second.ok) throw new Error('conversion failed');
    expect(first.metadata.duration).toBeGreaterThan(0.9);
    expect(second.sha256).toBe(first.sha256);
    const bytes = await readFile(first.path);
    expect(bytes.includes('SECRET-TAG')).toBe(false);
    expect(bytes.includes('A_OPUS')).toBe(true);
  });

  it('does not let the content choose another demuxer', async () => {
    // A playlist pointing at a local file: the forced MPEG demuxer rejects it.
    expect(
      await convert(
        '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nfile:///etc/passwd\n#EXT-X-ENDLIST\n',
        'video/mpeg'
      )
    ).toEqual({ ok: false, reason: 'source_container_unsupported' });
  });

  it.each([
    ['a transport stream', Buffer.from([0x47, 0x40, 0x00, 0x10])],
    ['an AVI', Buffer.from('RIFF....AVI LIST')],
    ['an ID3 tag', Buffer.from('ID3 tag before anything')],
  ])('names the container of %s as unsupported', async (_name, body) => {
    expect(await convert(body, 'video/mpeg')).toEqual({
      ok: false,
      reason: 'source_container_unsupported',
    });
  });

  describe('damaged and unusual sources', () => {
    let clip: Buffer;
    beforeAll(() => {
      clip = generateMpeg({ seconds: 4, size: '320x240', extra: ['-bf', '2'] });
    });
    const zeroed = (from: number, to: number): Buffer => {
      const copy = Buffer.from(clip);
      copy.fill(
        0,
        Math.floor(copy.length * from),
        Math.floor(copy.length * to)
      );
      return copy;
    };

    it.each([
      ['a zeroed middle', () => zeroed(0.25, 0.75), 'source_damaged'],
      ['a zeroed tail', () => zeroed(0.25, 1), 'source_damaged'],
      [
        'a cut-off last packet',
        () => clip.subarray(0, Math.floor(clip.length * 0.6) + 7),
        'source_damaged',
      ],
    ])('refuses %s', async (_name, body, reason) => {
      expect(await convert(body(), 'video/mpeg')).toEqual({
        ok: false,
        reason,
      });
    });

    // Video CD pads after every audio packet: the allowance is per gap. Only the
    // structure check runs, so that a long clip stays cheap.
    it.each([
      ['pal-vcd', 20],
      ['ntsc-vcd', 3],
      ['pal-svcd', 3],
      ['pal-dvd', 3],
    ] as const)('accepts an intact %s stream', async (target, seconds) => {
      const path = join(work, target + '.mpg');
      await writeFile(path, generateMpeg({ seconds, target }));
      expect(await isIntactProgramStream(path)).toBe(true);
    });

    it('accepts trailing padding up to one gap and 0xFF stuffing', async () => {
      const path = join(work, 'padded.mpg');
      for (const [tail, intact] of [
        [Buffer.alloc(2324), true],
        [Buffer.alloc(2324, 0xff), true],
        // 45 empty Video CD sectors
        [Buffer.alloc(45 * 2324), true],
        [Buffer.alloc(8192, 0xff), false],
        [Buffer.concat([Buffer.alloc(8192), Buffer.from([1])]), false],
      ] as const) {
        await writeFile(path, Buffer.concat([clip, tail]));
        expect(await isIntactProgramStream(path)).toBe(intact);
      }
      // The same run of zeros between two packets stays damage.
      await writeFile(
        path,
        Buffer.concat([clip.subarray(0, -4), Buffer.alloc(8192), clip])
      );
      expect(await isIntactProgramStream(path)).toBe(false);
      expect(
        await convert(
          Buffer.concat([clip, Buffer.alloc(45 * 2324)]),
          'video/mpeg'
        )
      ).toMatchObject({ ok: true });
    });

    // Full conversions: frames spread over several packets must still count.
    it.each(['pal-vcd', 'pal-svcd', 'pal-dvd'] as const)(
      'converts a short %s clip',
      async (target) => {
        expect(
          await convert(generateMpeg({ seconds: 2, target }), 'video/mpeg')
        ).toMatchObject({
          ok: true,
          // 4:3 pixels of 352x288, 480x576 and 720x576 alike
          metadata: { width: expect.any(Number), height: expect.any(Number) },
        });
      },
      300_000
    );

    // From about 8 seconds on, DVD audio timestamps jitter enough for the WebM
    // muxer to stop without `aresample=async=1`.
    it('converts a DVD clip whose audio timestamps jitter', async () => {
      const dvd = generateMpeg({
        seconds: 12,
        target: 'pal-dvd',
        extra: ['-s', '96x64'],
      });
      expect(await convert(dvd, 'video/mpeg')).toMatchObject({ ok: true });
    }, 300_000);

    it('works with an ffmpeg that predates -fps_mode', async () => {
      const old = join(work, 'old-ffmpeg');
      await writeFile(
        old,
        '#!/bin/sh\nfor a; do [ "$a" = -fps_mode ] && { echo "Unrecognized option fps_mode" >&2; exit 1; }; done\ncase " $* " in *" -h long "*) ffmpeg "$@" | grep -v fps_mode; exit 0;; esac\nexec ffmpeg "$@"\n'
      );
      await chmod(old, 0o700);
      expect((await detectFfmpeg({ ffmpegPath: old }))?.syncOption).toBe(
        '-vsync'
      );
      expect(
        await convert(clip, 'video/mpeg', { ffmpegPath: old })
      ).toMatchObject({ ok: true });
    });

    it('does not blame the source for an encoder error', async () => {
      const failing = join(work, 'failing-ffmpeg');
      await writeFile(
        failing,
        '#!/bin/sh\ncase "$*" in *file:*) echo "[libvpx-vp9 @ 0x1] Failed to encode frame" >&2; exit 1;; esac\nexec ffmpeg "$@"\n'
      );
      await chmod(failing, 0o700);
      expect(
        await convert(clip, 'video/mpeg', { ffmpegPath: failing })
      ).toEqual({ ok: false, reason: 'conversion_failed' });
    });

    it('refuses corrupted picture data inside intact packets', async () => {
      // Overwrite slice data only: every pack and packet header survives.
      const copy = Buffer.from(clip);
      const slice = Buffer.from([0, 0, 1, 1]);
      let at = copy.indexOf(slice, Math.floor(copy.length / 3));
      for (let n = 0; n < 12 && at >= 0; n++) {
        copy.fill(0xff, at + 5, at + 60);
        at = copy.indexOf(slice, at + 200);
      }
      expect(await convert(copy, 'video/mpeg')).toEqual({
        ok: false,
        reason: 'source_decode_errors',
      });
    });

    it('refuses an output with fewer frames than the source holds', async () => {
      // An ffmpeg that quietly stops early and reports success.
      const short = join(work, 'short-ffmpeg');
      await writeFile(
        short,
        '#!/bin/sh\nfor a; do last=$a; done\ncase "$last" in file:*) n=$#; i=1; for a; do [ $i -lt $n ] && set -- "$@" "$a"; i=$((i+1)); done; shift $n; exec ffmpeg "$@" -frames:v 40 "$last";; esac\nexec ffmpeg "$@"\n'
      );
      await chmod(short, 0o700);
      expect(await convert(clip, 'video/mpeg', { ffmpegPath: short })).toEqual({
        ok: false,
        reason: 'output_truncated',
      });
    });

    it.each([
      ['B-frames', () => clip],
      [
        'a non-zero start time',
        () =>
          generateMpeg({
            seconds: 2,
            extra: ['-bf', '2', '-output_ts_offset', '3600'],
          }),
      ],
      [
        'MPEG-2 video',
        () =>
          generateMpeg({
            seconds: 2,
            extra: ['-c:v', 'mpeg2video', '-bf', '2'],
          }),
      ],
    ])('still converts an intact clip with %s', async (_name, body) => {
      expect(await convert(body(), 'video/mpeg')).toMatchObject({ ok: true });
    });
  });

  it('enforces input, output and time limits', async () => {
    for (const [limits, reason] of [
      [{ videoInputBytes: 10 }, 'input_too_large'],
      [{ videoOutputBytes: 100 }, 'output_too_large'],
      [{ videoTimeoutMs: 1 }, 'conversion_timeout'],
    ] as const) {
      expect(await convert(mpeg, 'video/mpeg', { limits })).toEqual({
        ok: false,
        reason,
      });
    }
  });
});
