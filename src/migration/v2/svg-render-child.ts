/**
 * Renders one untrusted SVG in its own process, so that the parent's deadline
 * and memory limit cover the check as well as librsvg. argv: source, output,
 * min side, max side, max intrinsic side. A refusal prints its reason and
 * exits 3; anything else that fails exits 1.
 */
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { checkSvg, SvgRejected } from './svg-policy.js';

const [source, output, ...sizes] = process.argv.slice(2);
const [minSide, maxSide, maxIntrinsic] = sizes.map(Number) as [
  number,
  number,
  number,
];
const rasterMaxPixels = maxSide * maxSide;

class Refused extends Error {}

/**
 * Decode every embedded image completely and hand it on as PNG. The renderer
 * silently skips what it cannot decode (GIF, WebP, a truncated or mislabelled
 * file), which would drop part of the drawing without any error.
 */
async function reencode(payloads: string[]): Promise<string[]> {
  let pixels = 0;
  const images: string[] = [];
  for (const payload of payloads) {
    try {
      const image = sharp(Buffer.from(payload, 'base64'), {
        limitInputPixels: rasterMaxPixels,
        failOn: 'warning',
      });
      const info = await image.metadata();
      if (!['png', 'jpeg', 'gif', 'webp'].includes(info.format ?? '')) {
        throw new Refused('svg_embedded_image');
      }
      pixels += (info.width ?? 0) * (info.height ?? 0);
      if (pixels > rasterMaxPixels) throw new Refused('dimensions_too_large');
      // As a browser shows it: EXIF orientation applied.
      const png = await image.autoOrient().png().toBuffer();
      images.push('data:image/png;base64,' + png.toString('base64'));
    } catch (error) {
      if (error instanceof Refused) throw error;
      throw new Refused(
        /pixel limit/i.test(String((error as Error)?.message))
          ? 'dimensions_too_large'
          : 'svg_embedded_image'
      );
    }
  }
  return images;
}

/**
 * Text without a font for its characters renders as boxes or not at all. Asks
 * fontconfig; where `fc-list` cannot be run, drawn text refuses the file.
 */
function checkFonts(characters: Set<number>): void {
  const wanted = [...characters]
    .filter(
      (code) =>
        !/[\s\p{Cc}\p{Default_Ignorable_Code_Point}]/u.test(
          String.fromCodePoint(code)
        )
    )
    .sort((a, b) => a - b);
  if (wanted.length === 0) return;
  let listed: string;
  try {
    listed = execFileSync('fc-list', ['--format', '%{charset}\n'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    throw new Refused('svg_fonts_unchecked');
  }
  const ranges = listed
    .split(/\s+/)
    .filter(Boolean)
    .map((range) => range.split('-').map((hex) => parseInt(hex, 16)))
    .map(([from, to]) => [from!, to ?? from!] as const)
    .sort((a, b) => a[0] - b[0]);
  let next = 0;
  let covered = -1;
  for (const code of wanted) {
    while (next < ranges.length && ranges[next]![0] <= code) {
      covered = Math.max(covered, ranges[next++]![1]);
    }
    if (code > covered) throw new Refused('svg_missing_font');
  }
}

async function render(): Promise<void> {
  sharp.cache(false);
  sharp.concurrency(1);
  const svg = checkSvg(await readFile(source!));
  checkFonts(svg.characters);
  // A buffer, not a path: the SVG has no base directory to load from.
  const input = Buffer.from(svg.text(await reencode(svg.rasters)), 'utf8');
  // unlimited: a re-encoded photo exceeds libxml's default attribute size; the
  // deadline and memory limit of this process bound the parse.
  const meta = await sharp(input, {
    limitInputPixels: false,
    unlimited: true,
  }).metadata();
  const side = Math.max(meta.width, meta.height);
  if (!(side > 0) || side > maxIntrinsic) {
    throw new Refused('dimensions_too_large');
  }
  const scale = Math.min(Math.max(side, minSide), maxSide) / side;
  const density = Math.min(Math.max(72 * scale, 1), 100000);
  await sharp(input, {
    density,
    limitInputPixels: rasterMaxPixels * 2,
    unlimited: true,
  })
    .resize({
      width: maxSide,
      height: maxSide,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .ensureAlpha()
    .png({ compressionLevel: 9 })
    .toFile(output!);
  // Nothing visible at all: whatever was meant to be there is missing.
  const stats = await sharp(output!).stats();
  if (stats.channels[3]!.max === 0) throw new Refused('svg_blank');
}

render().catch((error: unknown) => {
  const reason =
    error instanceof SvgRejected
      ? error.reason
      : error instanceof Refused
        ? error.message
        : /pixel limit/i.test(String((error as Error)?.message))
          ? 'dimensions_too_large'
          : null;
  if (reason === null) process.exit(1);
  process.stdout.write(reason, () => process.exit(3));
});
