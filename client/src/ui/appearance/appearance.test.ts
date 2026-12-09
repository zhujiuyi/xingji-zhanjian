import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { PORTRAIT_NUMBERS, PORTRAIT_STYLES, portraitAssetName } from '@xj/shared/appearance/types';
import { FACTIONS } from '@xj/shared/config/types';
import { buildHangarShell } from '../station/hangarThemes';

it('uses all forty-eight authored faction portraits and four distinct hangar structures', () => {
  const portraits = FACTIONS.flatMap((faction) => PORTRAIT_STYLES.flatMap((style) =>
    PORTRAIT_NUMBERS.map((index) => portraitAssetName(faction, `${style}-${index}`))));
  expect(new Set(portraits).size).toBe(48);
  for (const portrait of portraits) {
    expect(existsSync(fileURLToPath(new URL(`../../../../素材/头像立绘/${portrait}.png`, import.meta.url))), portrait).toBe(true);
  }
  const use = FACTIONS.map((faction) => {
    const shapes = new Set<string>();
    buildHangarShell(faction).traverse((part) => {
      if ('geometry' in part) shapes.add((part.geometry as { type: string }).type);
    });
    return [...shapes].sort().join(' ');
  });
  expect(new Set(use).size).toBe(4);
});
