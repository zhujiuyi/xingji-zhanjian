import { create } from 'zustand';
import type { FleetGroupView } from '@xj/shared/social/playerGroup';

export const emptyGroup: FleetGroupView = { group: null, invites: [], broadcast: null };
export const usePlayerGroup = create<FleetGroupView>(() => emptyGroup);
