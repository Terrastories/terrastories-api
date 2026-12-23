/**
 * Independent check of an MPEG program stream: it must be an unbroken chain of
 * packs and packets to the end of the file. Zeroed or overwritten regions and a
 * packet cut off at the end are invisible to ffmpeg's exit code, which
 * resynchronizes and carries on.
 */
import { open } from 'node:fs/promises';

/**
 * Longest run of padding accepted between two packets (and at the end):
 * Video CD leaves 20 bytes after audio packets and whole 2324-byte sectors.
 */
const MAX_PADDING_BYTES = 4096;
const WINDOW = 1 << 20;

export async function isIntactProgramStream(path: string): Promise<boolean> {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    const window = Buffer.alloc(WINDOW);
    let start = 0;
    let length = 0;
    let at = 0;
    let padding = 0;
    let first = true;
    while (at < size) {
      if (at + 14 > start + length && start + length < size) {
        start = at;
        ({ bytesRead: length } = await handle.read(window, 0, WINDOW, at));
        if (length === 0) return false;
      }
      const head = window.subarray(
        at - start,
        Math.min(at - start + 14, length)
      );
      if (head[0] === 0 && head[1] === 0 && head[2] === 1) {
        const id = head[3] ?? 0;
        let step: number;
        if (id === 0xba) {
          // pack header: MPEG-2 (with stuffing) or MPEG-1
          if ((head[4]! & 0xc0) === 0x40 && head.length >= 14) {
            step = 14 + (head[13]! & 7);
          } else if ((head[4]! & 0xf0) === 0x20) {
            step = 12;
          } else {
            return false;
          }
        } else if (id === 0xb9) {
          step = 4;
        } else if (id >= 0xbb && head.length >= 6) {
          step = 6 + head.readUInt16BE(4);
        } else {
          return false;
        }
        if (first && id !== 0xba) return false;
        first = false;
        if (at + step > size) return false;
        at += step;
        padding = 0;
      } else if (
        !first &&
        // zero padding, or the 0xFF stuffing some MPEG-1 packs are filled with
        (head[0] === 0 || head[0] === 0xff) &&
        ++padding <= MAX_PADDING_BYTES
      ) {
        at += 1;
      } else {
        return false;
      }
    }
    return !first;
  } finally {
    await handle.close();
  }
}
