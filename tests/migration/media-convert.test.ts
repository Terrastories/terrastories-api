/**
 * Offline converter for legacy SVG and MPEG media: hostile inputs, limits and
 * verified, reproducible output.
 */
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  hasFfmpeg,
  ILLUSTRATOR_SVG,
  INKSCAPE_SVG,
  SMALL_SVG,
} from './media-fixtures.js';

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
      svg('<switch><foreignObject><p>text</p></foreignObject></switch>'),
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
      'UTF-16',
      Buffer.from(String.fromCharCode(0xfeff) + '<svg/>', 'utf16le'),
      'svg_not_utf8',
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
    const { text } = checkSvg(Buffer.from(ILLUSTRATOR_SVG));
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
    expect(checkSvg(Buffer.from(INKSCAPE_SVG)).text).not.toContain(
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

  it('limits the memory of the render process', async () => {
    expect(
      await convert(SMALL_SVG, 'image/svg+xml', {
        // Far below what node needs: proves the limit reaches the child.
        limits: { svgMemoryBytes: 256 * 1024 * 1024 },
      })
    ).toEqual({ ok: false, reason: 'conversion_failed' });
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
    ).toEqual({ ok: false, reason: 'source_damaged' });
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
