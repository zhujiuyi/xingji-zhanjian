import { loadConfigPack } from '@xj/shared/config/pack';
import type { FactionKey } from '@xj/shared/config/types';
import { rankNameOf } from '@xj/shared/formulas/faction';
import type { MsgType } from '@xj/shared/protocol/messages';
import type { LordRef } from '@xj/shared/territory/types';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import type { Reply } from '../../net/connection';
import { useUi } from '../../state/store';
import { lordName, territoryErrorText } from './territoryLogic';

/** 领地窗口各页签共用的配置、星图和请求封装 */
export const pack = loadConfigPack();
export const starMap = loadStarMap();

export const itemName = (key: string): string => pack.names[key] ?? key;
export const lord = (ref: LordRef | null | undefined): string => lordName(ref, pack.faction.rankNames);
export const rankName = (faction: FactionKey | null, rank: number): string => rankNameOf(pack.faction, faction, rank);
export const planetName = (id: number): string => starMap.planets[id]?.name ?? `星球 #${id}`;
export const stationName = (id: number): string => starMap.stations[id]?.name ?? (id >= 61_000_000 ? `玩家空间站 #${id - 61_000_000}` : `空间站 #${id}`);

/** 发请求；失败时按领地口径弹中文提示（不用 act.req，免得通用提示和这里重复） */
export async function treq(type: MsgType, payload: unknown, faction: FactionKey | null = null): Promise<Reply> {
  const r = await act.conn.request(type, payload);
  if (!r.ok) useUi.getState().toast(territoryErrorText(r.code, r.params, { names: pack.names, rankName: (n) => rankName(faction, n) }));
  return r;
}

export const toastInfo = (text: string): void => useUi.getState().toast(text, 'info');
