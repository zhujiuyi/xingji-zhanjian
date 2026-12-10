import { expect, it } from 'vitest';
import {
  activeTab,
  anchored,
  defaultFrame,
  dockRect,
  fromAnchor,
  mergeTabs,
  mountFrame,
  resetDesktop,
  tabIds,
  updateFrame,
} from './desktop';

it('keeps right and bottom offsets on resize and docks joined windows as one panel', () => {
  resetDesktop();
  const rect = { x: 900, y: 610, w: 300, h: 160 };
  const base = { ...defaultFrame('market', rect), ...anchored(rect, 1280, 800) };
  expect(fromAnchor(base, 1600, 1000)).toEqual({ x: 1220, y: 810, w: 300, h: 160 });
  const market = mountFrame('market', '市场', base);
  const wallet = mountFrame('wallet', '钱包', base);
  try {
    updateFrame('wallet', { dock: 'right' });
    mergeTabs('market', 'wallet');
    expect(tabIds('market')).toEqual(['market', 'wallet']);
    expect(activeTab('wallet')).toBe('market');
    expect(dockRect('market', 1280, 800)).toEqual({ x: 860, y: 0, w: 420, h: 800 });
  } finally {
    market();
    wallet();
    resetDesktop();
  }
});
