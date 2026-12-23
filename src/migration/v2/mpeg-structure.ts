/**
 * Independent check of an MPEG program stream: it must be an unbroken chain of
 * packs and packets to the end of the file. Zeroed or overwritten regions and a
 * packet cut off at the end are invisible to ffmpeg's exit code, which
 * resynchronizes and carries on.
 */
import { open, type FileHandle } from 'node:fs/promises';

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
    let packetEnd = 0;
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
        packetEnd = at;
      } else if (
        !first &&
        // zero padding, or the 0xFF stuffing some MPEG-1 packs are filled with
        (head[0] === 0 || head[0] === 0xff) &&
        ++padding <= MAX_PADDING_BYTES
      ) {
        at += 1;
      } else {
        // Longer zero padding is accepted only as the rest of the file.
        return (
          head[0] === 0 &&
          padding > MAX_PADDING_BYTES &&
          (await isZeroTail(handle, packetEnd, size))
        );
      }
    }
    return !first;
  } finally {
    await handle.close();
  }
}

/** Whether the file starts with a pack header, as a program stream does. */
export async function isProgramStream(path: string): Promise<boolean> {
  const handle = await open(path, 'r');
  try {
    const head = Buffer.alloc(4);
    const { bytesRead } = await handle.read(head, 0, 4, 0);
    return bytesRead === 4 && head.readUInt32BE(0) === 0x000001ba;
  } finally {
    await handle.close();
  }
}

/**
 * Only zeros from `from` on, after a packet that does not itself end in them:
 * a region zeroed by a broken copy starts inside a packet far more often than
 * exactly behind one.
 */
async function isZeroTail(
  handle: FileHandle,
  from: number,
  size: number
): Promise<boolean> {
  const before = Buffer.alloc(16);
  await handle.read(before, 0, 16, Math.max(from - 16, 0));
  if (before.every((byte) => byte === 0)) return false;
  const chunk = Buffer.alloc(64 * 1024);
  for (let at = from; at < size;) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, at);
    if (bytesRead === 0 || chunk.subarray(0, bytesRead).some((b) => b !== 0)) {
      return false;
    }
    at += bytesRead;
  }
  return true;
}
