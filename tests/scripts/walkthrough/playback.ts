import { expect } from 'vitest';
import type { StepRecord } from '../../../scripts/walkthrough/walk.js';

/** Every media playback step ran and streamed a partial response. */
export function expectAllMediaPlayed(records: StepRecord[]): void {
  for (const say of [
    'plays its media (first bytes only)',
    'plays the media; the browser asks for the first bytes',
    'presses play on the story media; the browser asks for the first bytes only',
  ]) {
    const played = records.filter((r) => r.text === say);
    expect(played.length, say).toBeGreaterThan(0);
    expect(
      played.filter((r) => r.outcome !== 'pass' || r.status !== 206),
      say
    ).toEqual([]);
  }
}
