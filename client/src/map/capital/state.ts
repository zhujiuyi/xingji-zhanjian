import { create } from 'zustand';
import type { JumpQueryResult } from '@xj/shared/capital/types';

interface JumpMapState {
  showLinks: boolean;
  result: JumpQueryResult | null;
  viewer: number | null;
  openVersion: number;
  show: (showLinks: boolean) => void;
  openPanel: () => void;
}

export const useJumpMap = create<JumpMapState>((set) => ({
  showLinks: false, result: null, viewer: null, openVersion: 0,
  show: (showLinks) => set({ showLinks }),
  openPanel: () => set(s => ({ openVersion: s.openVersion + 1 })),
}));
