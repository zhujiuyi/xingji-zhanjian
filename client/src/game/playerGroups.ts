import { MsgType } from '@xj/shared/protocol/messages';
import type { FleetGroupView } from '@xj/shared/social/playerGroup';
import { conn } from './actions';
import { useUi } from '../state/store';

import { emptyGroup, usePlayerGroup } from '../state/playerGroup';
export { usePlayerGroup } from '../state/playerGroup';
let version = 0;
export function clearGroup(): void {
  version++;
  usePlayerGroup.setState(emptyGroup);
}
export async function refreshGroup(): Promise<void> {
  const id = useUi.getState().characterId;
  const request = ++version;
  if (!id) return;
  const r = await conn.request(MsgType.FleetGroupQuery);
  if (r.ok && id === useUi.getState().characterId && version === request) usePlayerGroup.setState(r.payload as FleetGroupView);
}
conn.on(MsgType.FleetGroupUpdate, () => void refreshGroup());
