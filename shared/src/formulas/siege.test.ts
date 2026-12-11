import { expect, it } from 'vitest';
import { advanceCapture } from './siege';

it('completes a two-hour occupation on the tick that supplies the remaining time', () => {
  const durationS = 2 * 3_600;
  let progress = 0;
  for (let round = 0; round < 18; round++) progress = advanceCapture(progress, 10, durationS);
  for (let round = 0; round < 116; round++) progress = advanceCapture(progress, 60, durationS);

  expect(progress).toBeLessThan(1);
  expect(advanceCapture(progress, 60, durationS)).toBe(1);
});

it('lets every manufacturing recipe start at least one batch, including war items', async () => {
  const { loadConfigPack } = await import('../config/pack');
  const { maxRunsOf } = await import('./industry');
  const pack = loadConfigPack();
  expect(maxRunsOf(pack, 'capture_device')).toBe(1);
  expect(maxRunsOf(pack, 'standard_ammo_box')).toBe(100);
  expect(Object.entries(pack.recipes).filter(([key, recipe]) => maxRunsOf(pack, recipe.product ?? key) < 1)).toEqual([]);
});
