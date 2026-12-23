/**
 * Offline conversion of legacy media types V2 does not serve (audit GAP-05,
 * owner decision 2026-12-23): SVG -> PNG (sharp) and MPEG program stream ->
 * WebM (system ffmpeg). Node migration tool only: nothing here may be imported
 * by the API runtime or the Workers bundle.
 *
 * Every input is untrusted. A file that cannot be converted safely is reported
 * with a reason and stays archive-only; it is never dropped.
 */
import { spawn } from 'node:child_process';
import { mkdir, open, readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileTypeFromBuffer } from 'file-type/core';
import sharp from 'sharp';
import {
  directUploadMaxBytes,
  MAX_DIRECT_VIDEO_UPLOAD_BYTES,
  MAX_IMAGE_UPLOAD_BYTES,
  MEDIA_MIME_RULES,
} from '../../shared/schemas/media-v2.js';
import { checkSvg, SvgRejected, type SvgRejection } from './svg-policy.js';
import { sha256OfFile } from './media.js';
import {
  CONVERSION_TARGETS,
  type ConvertibleType,
  type ConversionOutcome,
  type ConvertedMedia,
} from './conversion-policy.js';

export type ConversionFailure =
  | SvgRejection
  | 'ffmpeg_unavailable'
  | 'input_too_large'
  | 'dimensions_too_large'
  | 'conversion_timeout'
  | 'conversion_failed'
  | 'output_too_large'
  | 'output_invalid';

export interface ConversionLimits {
  svgInputBytes: number;
  svgTimeoutMs: number;
  videoInputBytes: number;
  videoOutputBytes: number;
  videoTimeoutMs: number;
}

const DEFAULT_LIMITS: ConversionLimits = {
  svgInputBytes: MAX_IMAGE_UPLOAD_BYTES,
  svgTimeoutMs: 60_000,
  videoInputBytes: MAX_DIRECT_VIDEO_UPLOAD_BYTES,
  videoOutputBytes: directUploadMaxBytes(MEDIA_MIME_RULES['video/webm']!),
  videoTimeoutMs: 2 * 60 * 60 * 1000,
};

/** Longest PNG side: small drawings are scaled up to MIN, large ones down. */
export const PNG_MIN_SIDE = 1024;
export const PNG_MAX_SIDE = 4096;
const SVG_MAX_INTRINSIC_SIDE = 30_000;
const RASTER_MAX_PIXELS = PNG_MAX_SIDE * PNG_MAX_SIDE;
const FFMPEG_THREADS = '2';

export interface ConversionOptions {
  /** Executables; resolved through PATH by default. */
  ffmpegPath?: string;
  ffprobePath?: string;
  limits?: Partial<ConversionLimits>;
}

export interface ConversionSource {
  blobId: string;
  type: ConvertibleType;
  /** Verified source payload inside the bundle. */
  path: string;
}

class Failed extends Error {
  constructor(readonly reason: ConversionFailure) {
    super(reason);
  }
}

/** No migration secrets (database URLs, storage keys) reach the converters. */
function childEnvironment(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
  };
}

/** Run without a shell; SIGKILL at the deadline; stdout only, bounded. */
function run(
  command: string,
  args: string[],
  timeoutMs: number,
  input?: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: childEnvironment(),
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
    });
    let output = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout!.on('data', (chunk: Buffer) => {
      if (output.length < 1024 * 1024) output += chunk.toString('utf8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      reject(new Failed('conversion_failed'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Failed('conversion_timeout'));
      else if (code === 3) reject(new Failed('dimensions_too_large'));
      else if (code !== 0) reject(new Failed('conversion_failed'));
      else resolve(output);
    });
    if (input !== undefined) {
      child.stdin!.on('error', () => undefined);
      child.stdin!.end(input);
    }
  });
}

// librsvg cannot be interrupted in-process, so it renders in a child that is
// killed at the deadline. Reading from stdin gives the SVG no base directory.
const RENDER_SCRIPT = `
const sharp = require(process.argv[1]);
const [out, min, max, intrinsic] = process.argv.slice(2);
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', async () => {
  try {
    sharp.cache(false);
    sharp.concurrency(1);
    const input = Buffer.concat(chunks);
    const meta = await sharp(input, { limitInputPixels: false }).metadata();
    const side = Math.max(meta.width, meta.height);
    if (!(side > 0) || side > Number(intrinsic)) process.exit(3);
    const scale = Math.min(Math.max(side, Number(min)), Number(max)) / side;
    const density = Math.min(Math.max(72 * scale, 1), 100000);
    await sharp(input, { density, limitInputPixels: Number(max) * Number(max) * 2 })
      .resize({ width: Number(max), height: Number(max), fit: 'inside', withoutEnlargement: true })
      .ensureAlpha()
      .png({ compressionLevel: 9 })
      .toFile(out);
  } catch (error) {
    process.exit(/pixel limit/i.test(String(error && error.message)) ? 3 : 1);
  }
});
`;

async function checkRasters(payloads: string[]): Promise<void> {
  let pixels = 0;
  for (const payload of payloads) {
    let info;
    try {
      info = await sharp(Buffer.from(payload, 'base64'), {
        limitInputPixels: RASTER_MAX_PIXELS,
      }).metadata();
    } catch {
      throw new Failed('dimensions_too_large');
    }
    if (!['png', 'jpeg', 'gif', 'webp'].includes(info.format ?? '')) {
      throw new Failed('svg_external_reference');
    }
    pixels += (info.width ?? 0) * (info.height ?? 0);
    if (pixels > RASTER_MAX_PIXELS) throw new Failed('dimensions_too_large');
  }
}

interface Produced {
  metadata: { width: number; height: number; duration?: number };
  tool: string;
  toolVersion: string;
}

async function renderSvg(
  source: string,
  output: string,
  limits: ConversionLimits
): Promise<Produced> {
  if ((await stat(source)).size > limits.svgInputBytes) {
    throw new Failed('input_too_large');
  }
  const svg = checkSvg(await readFile(source));
  await checkRasters(svg.rasters);
  const require = createRequire(import.meta.url);
  await run(
    process.execPath,
    [
      '-e',
      RENDER_SCRIPT,
      require.resolve('sharp'),
      output,
      String(PNG_MIN_SIDE),
      String(PNG_MAX_SIDE),
      String(SVG_MAX_INTRINSIC_SIDE),
    ],
    limits.svgTimeoutMs,
    svg.text
  );
  const info = await sharp(output).metadata();
  if (info.format !== 'png' || !info.width || !info.height) {
    throw new Failed('output_invalid');
  }
  const versions = sharp.versions as Record<string, string | undefined>;
  return {
    metadata: { width: info.width, height: info.height },
    tool: 'sharp',
    toolVersion: ['sharp', 'vips', 'rsvg']
      .filter((name) => versions[name])
      .map((name) => name + ' ' + versions[name])
      .join(', '),
  };
}

export interface FfmpegTools {
  ffmpeg: string;
  ffprobe: string;
  version: string;
}

/** Null when ffmpeg, ffprobe or a required encoder is not available. */
export async function detectFfmpeg(
  options: ConversionOptions = {}
): Promise<FfmpegTools | null> {
  const ffmpeg = options.ffmpegPath ?? 'ffmpeg';
  const ffprobe = options.ffprobePath ?? 'ffprobe';
  try {
    const version = /^ffmpeg version (\S+)/.exec(
      await run(ffmpeg, ['-version'], 10_000)
    )?.[1];
    const encoders = await run(ffmpeg, ['-hide_banner', '-encoders'], 10_000);
    await run(ffprobe, ['-version'], 10_000);
    if (!version || !/\blibvpx-vp9\b/.test(encoders)) return null;
    if (!/\blibopus\b/.test(encoders)) return null;
    return { ffmpeg, ffprobe, version };
  } catch {
    return null;
  }
}

/** Bit-exact flags keep the output reproducible for one ffmpeg build. */
export function ffmpegArguments(
  source: string,
  output: string,
  maxBytes: number
): string[] {
  return [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-xerror',
    '-n',
    // input options: local files only, and the content cannot pick a demuxer
    '-protocol_whitelist',
    'file',
    '-threads',
    FFMPEG_THREADS,
    '-max_pixels',
    String(8192 * 4320),
    '-f',
    'mpeg',
    '-i',
    'file:' + source,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
    '-vf',
    'yadif=deint=interlaced',
    '-pix_fmt',
    'yuv420p',
    '-c:v',
    'libvpx-vp9',
    '-crf',
    '32',
    '-b:v',
    '0',
    '-deadline',
    'good',
    '-cpu-used',
    '4',
    '-row-mt',
    '0',
    '-c:a',
    'libopus',
    '-b:a',
    '96k',
    '-ac',
    '2',
    '-threads',
    FFMPEG_THREADS,
    '-fflags',
    '+bitexact',
    '-flags:v',
    '+bitexact',
    '-flags:a',
    '+bitexact',
    // stops a runaway encode; a file that reaches it is rejected, not kept
    '-fs',
    String(maxBytes + 1),
    '-f',
    'webm',
    'file:' + output,
  ];
}

async function encodeWebm(
  source: string,
  output: string,
  limits: ConversionLimits,
  tools: FfmpegTools
): Promise<Produced> {
  if ((await stat(source)).size > limits.videoInputBytes) {
    throw new Failed('input_too_large');
  }
  await run(
    tools.ffmpeg,
    ffmpegArguments(source, output, limits.videoOutputBytes),
    limits.videoTimeoutMs
  );
  if ((await stat(output)).size > limits.videoOutputBytes) {
    throw new Failed('output_too_large');
  }
  const probe = JSON.parse(
    await run(
      tools.ffprobe,
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-f',
        'matroska',
        '-show_entries',
        'stream=codec_type,codec_name,width,height:format=duration',
        '-of',
        'json',
        'file:' + output,
      ],
      60_000
    )
  ) as {
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
    }>;
    format?: { duration?: string };
  };
  const video = probe.streams?.find((s) => s.codec_type === 'video');
  const duration = Number(probe.format?.duration);
  if (
    video?.codec_name !== 'vp9' ||
    !video.width ||
    !video.height ||
    !(duration > 0)
  ) {
    throw new Failed('output_invalid');
  }
  return {
    metadata: { width: video.width, height: video.height, duration },
    tool: 'ffmpeg',
    toolVersion: tools.version,
  };
}

async function verifiedOutput(
  path: string,
  type: ConvertibleType,
  produced: Produced
): Promise<ConvertedMedia> {
  const mimeType = CONVERSION_TARGETS[type];
  const { sha256, size } = await sha256OfFile(path);
  if (size > directUploadMaxBytes(MEDIA_MIME_RULES[mimeType]!)) {
    throw new Failed('output_too_large');
  }
  // Same signature sniff the runtime applies to an upload of this type.
  const head = Buffer.alloc(Math.min(size, 8192));
  const handle = await open(path, 'r');
  try {
    await handle.read(head, 0, head.length, 0);
  } finally {
    await handle.close();
  }
  if (size === 0 || (await fileTypeFromBuffer(head))?.mime !== mimeType) {
    throw new Failed('output_invalid');
  }
  return { ok: true, path, mimeType, sha256, byteSize: size, ...produced };
}

/**
 * Convert each source into stagingDir, one at a time. ffmpeg is looked up only
 * when a video is present, and before any conversion starts.
 */
export async function convertMedia(
  sources: ConversionSource[],
  stagingDir: string,
  options: ConversionOptions = {}
): Promise<Map<string, ConversionOutcome>> {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const outcomes = new Map<string, ConversionOutcome>();
  if (sources.length === 0) return outcomes;
  const ffmpeg = sources.some((s) => s.type === 'video/mpeg')
    ? await detectFfmpeg(options)
    : null;
  await mkdir(stagingDir, { recursive: true, mode: 0o700 });
  let index = 0;
  for (const source of sources) {
    // Staging names never come from source data.
    const output = join(stagingDir, 'converted-' + index++);
    try {
      let produced: Produced;
      if (source.type === 'image/svg+xml') {
        produced = await renderSvg(source.path, output, limits);
      } else {
        if (!ffmpeg) throw new Failed('ffmpeg_unavailable');
        produced = await encodeWebm(source.path, output, limits, ffmpeg);
      }
      outcomes.set(
        source.blobId,
        await verifiedOutput(output, source.type, produced)
      );
    } catch (error) {
      const reason: ConversionFailure =
        error instanceof Failed || error instanceof SvgRejected
          ? error.reason
          : 'conversion_failed';
      outcomes.set(source.blobId, { ok: false, reason });
    }
  }
  return outcomes;
}
