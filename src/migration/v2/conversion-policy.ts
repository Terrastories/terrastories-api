/** Which unsupported legacy types the migration converts, and into what. */

export const CONVERSION_TARGETS = {
  'image/svg+xml': 'image/png',
  'video/mpeg': 'video/webm',
} as const;

export type ConvertibleType = keyof typeof CONVERSION_TARGETS;

export function isConvertibleType(mime: string): mime is ConvertibleType {
  return Object.hasOwn(CONVERSION_TARGETS, mime);
}

export interface ConvertedMedia {
  ok: true;
  /** Staged output file; never serialized. */
  path: string;
  mimeType: string;
  sha256: string;
  byteSize: number;
  tool: string;
  toolVersion: string;
  metadata: { width: number; height: number; duration?: number };
}

export type ConversionOutcome = ConvertedMedia | { ok: false; reason: string };
