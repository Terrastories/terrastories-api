/**
 * Renders one untrusted SVG in its own process, so that the parent's deadline
 * and memory limit cover the check as well as librsvg. argv: source, output,
 * min side, max side, max intrinsic side. A refusal prints its reason and
 * exits 3; anything else that fails exits 1.
 */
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

async function checkRasters(payloads: string[]): Promise<void> {
  let pixels = 0;
  for (const payload of payloads) {
    let info;
    try {
      info = await sharp(Buffer.from(payload, 'base64'), {
        limitInputPixels: rasterMaxPixels,
      }).metadata();
    } catch {
      throw new Refused('dimensions_too_large');
    }
    if (!['png', 'jpeg', 'gif', 'webp'].includes(info.format ?? '')) {
      throw new Refused('svg_external_reference');
    }
    pixels += (info.width ?? 0) * (info.height ?? 0);
    if (pixels > rasterMaxPixels) throw new Refused('dimensions_too_large');
  }
}

async function render(): Promise<void> {
  sharp.cache(false);
  sharp.concurrency(1);
  const svg = checkSvg(await readFile(source!));
  await checkRasters(svg.rasters);
  // A buffer, not a path: the SVG has no base directory to load from.
  const input = Buffer.from(svg.text, 'utf8');
  const meta = await sharp(input, { limitInputPixels: false }).metadata();
  const side = Math.max(meta.width, meta.height);
  if (!(side > 0) || side > maxIntrinsic) {
    throw new Refused('dimensions_too_large');
  }
  const scale = Math.min(Math.max(side, minSide), maxSide) / side;
  const density = Math.min(Math.max(72 * scale, 1), 100000);
  await sharp(input, { density, limitInputPixels: rasterMaxPixels * 2 })
    .resize({
      width: maxSide,
      height: maxSide,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .ensureAlpha()
    .png({ compressionLevel: 9 })
    .toFile(output!);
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
