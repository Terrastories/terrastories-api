/**
 * Offline converter for legacy SVG and MPEG media: hostile inputs, limits and
 * verified, reproducible output.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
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
import { generateMpeg, hasFfmpeg, SMALL_SVG } from './media-fixtures.js';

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
    ['a foreignObject', svg('<foreignObject/>'), 'svg_external_reference'],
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
    ).toEqual({ ok: false, reason: 'conversion_failed' });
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
