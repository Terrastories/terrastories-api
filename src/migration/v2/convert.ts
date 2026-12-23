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
import { mkdir, open, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fileTypeFromBuffer } from 'file-type/core';
import sharp from 'sharp';
import {
  directUploadMaxBytes,
  MAX_DIRECT_VIDEO_UPLOAD_BYTES,
  MAX_IMAGE_UPLOAD_BYTES,
  MEDIA_MIME_RULES,
} from '../../shared/schemas/media-v2.js';
import { isIntactProgramStream, isProgramStream } from './mpeg-structure.js';
import type { SvgRejection } from './svg-policy.js';
import { sha256OfFile } from './media.js';
import {
  CONVERSION_TARGETS,
  type ConvertibleType,
  type ConversionOutcome,
  type ConvertedMedia,
} from './conversion-policy.js';

export type ConversionFailure =
  | SvgRejection
  | 'svg_embedded_image'
  | 'svg_missing_font'
  | 'svg_fonts_unchecked'
  | 'svg_blank'
  | 'ffmpeg_unavailable'
  | 'input_too_large'
  | 'dimensions_too_large'
  | 'conversion_timeout'
  | 'conversion_failed'
  | 'source_container_unsupported'
  | 'source_damaged'
  | 'source_decode_errors'
  | 'output_truncated'
  | 'output_too_large'
  | 'output_invalid';

/** What the render child may report; anything else is not echoed. */
const CHILD_REASONS: ReadonlySet<string> = new Set<ConversionFailure>([
  'svg_not_utf8',
  'svg_not_well_formed',
  'svg_entity_declaration',
  'svg_script',
  'svg_external_reference',
  'svg_too_complex',
  'svg_unsupported_content',
  'svg_embedded_image',
  'svg_missing_font',
  'svg_fonts_unchecked',
  'svg_blank',
  'dimensions_too_large',
]);

/** A line naming the demuxer or a decoder: the fault is in the source. */
const SOURCE_ERROR =
  /\[(?:mpeg|mpeg1video|mpeg2video|mpegvideo|mpeg4|h264|mp1|mp1float|mp2|mp2float|mp3|mp3float|ac3|pcm_dvd|in#|dec:|vist#|aist#)[^\]]*\]|error while decoding|invalid data found/i;

export interface ConversionLimits {
  svgInputBytes: number;
  svgTimeoutMs: number;
  /** Data-segment limit of the SVG process (prlimit, where present). */
  svgMemoryBytes: number;
  videoInputBytes: number;
  videoOutputBytes: number;
  videoTimeoutMs: number;
}

const DEFAULT_LIMITS: ConversionLimits = {
  svgInputBytes: MAX_IMAGE_UPLOAD_BYTES,
  svgTimeoutMs: 60_000,
  svgMemoryBytes: 2 * 1024 * 1024 * 1024,
  videoInputBytes: MAX_DIRECT_VIDEO_UPLOAD_BYTES,
  videoOutputBytes: directUploadMaxBytes(MEDIA_MIME_RULES['video/webm']!),
  videoTimeoutMs: 2 * 60 * 60 * 1000,
};

/** Longest PNG side: small drawings are scaled up to MIN, large ones down. */
export const PNG_MIN_SIDE = 1024;
export const PNG_MAX_SIDE = 4096;
const SVG_MAX_INTRINSIC_SIDE = 30_000;
/** Frames a decoder may drop at the start of an open-GOP stream. */
const MAX_MISSING_FRAMES = 3;
const MAX_MISSING_SECONDS = 0.5;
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

interface Finished {
  code: number | null;
  stdout: string;
  /** At most the first 64 KiB. */
  stderr: string;
}

/** Run without a shell; SIGKILL at the deadline; output is bounded. */
function run(
  command: string,
  args: string[],
  timeoutMs: number
): Promise<Finished> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: childEnvironment(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < 1024 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      reject(new Failed('conversion_failed'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Failed('conversion_timeout'));
      else resolve({ code, stdout, stderr });
    });
  });
}

async function output(
  command: string,
  args: string[],
  timeoutMs: number
): Promise<string> {
  const finished = await run(command, args, timeoutMs);
  if (finished.code !== 0) throw new Failed('conversion_failed');
  return finished.stdout;
}

/** The child script, and the loader it needs when run from TypeScript. */
function renderChild(): string[] {
  const typescript = import.meta.url.endsWith('.ts');
  const script = fileURLToPath(
    new URL('./svg-render-child.' + (typescript ? 'ts' : 'js'), import.meta.url)
  );
  if (!typescript) return [script];
  const loader = createRequire(import.meta.url).resolve('tsx');
  return ['--import', pathToFileURL(loader).href, script];
}

/** Linux: cap the child's memory, sharp's native allocations included. */
async function limitMemory(
  bytes: number,
  command: string[]
): Promise<string[]> {
  try {
    await output('prlimit', ['--version'], 10_000);
  } catch {
    return command;
  }
  return ['prlimit', '--data=' + bytes, '--', ...command];
}

interface Produced {
  metadata: { width: number; height: number; duration?: number };
  tool: string;
  toolVersion: string;
}

async function renderSvg(
  source: string,
  target: string,
  limits: ConversionLimits
): Promise<Produced> {
  if ((await stat(source)).size > limits.svgInputBytes) {
    throw new Failed('input_too_large');
  }
  const [command, ...args] = await limitMemory(limits.svgMemoryBytes, [
    process.execPath,
    ...renderChild(),
    source,
    target,
    String(PNG_MIN_SIDE),
    String(PNG_MAX_SIDE),
    String(SVG_MAX_INTRINSIC_SIDE),
  ]);
  const finished = await run(command!, args, limits.svgTimeoutMs);
  if (finished.code === 3 && CHILD_REASONS.has(finished.stdout)) {
    throw new Failed(finished.stdout as ConversionFailure);
  }
  if (finished.code !== 0) throw new Failed('conversion_failed');
  const info = await sharp(target).metadata();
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
  /** `-fps_mode` arrived in ffmpeg 5.1; older builds spell it `-vsync`. */
  syncOption: '-fps_mode' | '-vsync';
}

/** Null when ffmpeg, ffprobe or a required encoder is not available. */
export async function detectFfmpeg(
  options: ConversionOptions = {}
): Promise<FfmpegTools | null> {
  const ffmpeg = options.ffmpegPath ?? 'ffmpeg';
  const ffprobe = options.ffprobePath ?? 'ffprobe';
  try {
    const version = /^ffmpeg version (\S+)/.exec(
      await output(ffmpeg, ['-version'], 10_000)
    )?.[1];
    const encoders = await output(
      ffmpeg,
      ['-hide_banner', '-encoders'],
      10_000
    );
    await output(ffprobe, ['-version'], 10_000);
    if (!version || !/\blibvpx-vp9\b/.test(encoders)) return null;
    if (!/\blibopus\b/.test(encoders)) return null;
    const help = await output(ffmpeg, ['-hide_banner', '-h', 'long'], 10_000);
    const syncOption = /^-fps_mode\b/m.test(help) ? '-fps_mode' : '-vsync';
    return { ffmpeg, ffprobe, version, syncOption };
  } catch {
    return null;
  }
}

/** Bit-exact flags keep the output reproducible for one ffmpeg build. */
export function ffmpegArguments(
  source: string,
  output: string,
  maxBytes: number,
  syncOption: FfmpegTools['syncOption'] = '-fps_mode'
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
    // one output frame per decoded frame, so the two can be counted
    syncOption,
    'passthrough',
    // DVD audio timestamps jitter by a few ms, which the muxer refuses
    '-af',
    'aresample=async=1',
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

interface Probe {
  streams?: Array<{
    codec_type?: string;
    codec_name?: string;
    width?: number;
    height?: number;
    nb_read_packets?: string;
    sample_aspect_ratio?: string;
  }>;
  format?: { duration?: string };
}

/** Demuxes without decoding: packet count per stream and duration. */
async function probePackets(
  tools: FfmpegTools,
  demuxer: 'mpeg' | 'matroska',
  path: string,
  timeoutMs: number
): Promise<Probe> {
  return JSON.parse(
    await output(
      tools.ffprobe,
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-f',
        demuxer,
        '-count_packets',
        '-show_entries',
        'stream=codec_type,codec_name,width,height,sample_aspect_ratio,nb_read_packets:format=duration',
        '-of',
        'json',
        'file:' + path,
      ],
      timeoutMs
    )
  ) as Probe;
}

async function encodeWebm(
  source: string,
  target: string,
  limits: ConversionLimits,
  tools: FfmpegTools
): Promise<Produced> {
  if ((await stat(source)).size > limits.videoInputBytes) {
    throw new Failed('input_too_large');
  }
  if (!(await isProgramStream(source))) {
    throw new Failed('source_container_unsupported');
  }
  if (!(await isIntactProgramStream(source))) {
    throw new Failed('source_damaged');
  }
  const encoded = await run(
    tools.ffmpeg,
    ffmpegArguments(source, target, limits.videoOutputBytes, tools.syncOption),
    limits.videoTimeoutMs
  );
  // At -loglevel error every line is a decode, demux or encode failure, even
  // when ffmpeg goes on and exits 0 with part of the video.
  // An encoder or muxer complaint refuses the file too, under another name.
  if (SOURCE_ERROR.test(encoded.stderr)) {
    throw new Failed('source_decode_errors');
  }
  if (encoded.code !== 0 || encoded.stderr.trim() !== '') {
    throw new Failed('conversion_failed');
  }
  if ((await stat(target)).size > limits.videoOutputBytes) {
    throw new Failed('output_too_large');
  }
  const before = await probePackets(tools, 'mpeg', source, 10 * 60_000);
  const after = await probePackets(tools, 'matroska', target, 10 * 60_000);
  const sourceVideo = before.streams?.find((s) => s.codec_type === 'video');
  const video = after.streams?.find((s) => s.codec_type === 'video');
  const duration = Number(after.format?.duration);
  if (
    video?.codec_name !== 'vp9' ||
    !video.width ||
    !video.height ||
    !(duration > 0)
  ) {
    throw new Failed('output_invalid');
  }
  const frames = Number(video.nb_read_packets);
  const sourceFrames = Number(sourceVideo?.nb_read_packets);
  const sourceDuration = Number(before.format?.duration);
  if (
    !(frames >= sourceFrames - MAX_MISSING_FRAMES) ||
    duration < sourceDuration - MAX_MISSING_SECONDS
  ) {
    throw new Failed('output_truncated');
  }
  // Width as displayed: DVD and Video CD pixels are not square.
  const [num, den] = (video.sample_aspect_ratio ?? '').split(':').map(Number);
  const width =
    num! > 0 && den! > 0
      ? Math.round((video.width * num!) / den!)
      : video.width;
  return {
    metadata: { width, height: video.height, duration },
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
        error instanceof Failed ? error.reason : 'conversion_failed';
      outcomes.set(source.blobId, { ok: false, reason });
    }
  }
  return outcomes;
}
