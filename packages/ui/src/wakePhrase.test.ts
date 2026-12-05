import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * #512: the wake phrase Master reads is « Hi Atlas » everywhere (README, orb, tray, Settings → Voice). The wake model
 * also accepts « hey / hello Atlas » (packages/voice/src/engine.ts WAKE), but the UI names one phrase only.
 */
describe('wake phrase in the UI (#512)', () => {
  it('no UI source says « Hey Atlas »', () => {
    const hits = readdirSync(__dirname)
      .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
      .filter((f) => /hey,? atlas/i.test(readFileSync(join(__dirname, f), 'utf8')));
    expect(hits).toEqual([]);
  });
});
