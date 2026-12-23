/** Synthetic legacy media for the conversion tests (no committed binaries). */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function hasFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** A one second 64x48 MPEG-1 program stream with sound and a title tag. */
export function generateMpeg(): Buffer {
  const out = join(mkdtempSync(join(tmpdir(), 'mpeg-fixture-')), 'clip.mpg');
  execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=64x48:rate=25:duration=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1',
      '-metadata',
      'title=SECRET-TAG',
      '-c:v',
      'mpeg1video',
      '-c:a',
      'mp2',
      '-f',
      'mpeg',
      out,
    ],
    { stdio: 'ignore' }
  );
  return readFileSync(out);
}

/** 20x10 drawing: opaque left half, transparent right half. */
export const SMALL_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10"><rect width="10" height="10" fill="#ff0000"/></svg>';
