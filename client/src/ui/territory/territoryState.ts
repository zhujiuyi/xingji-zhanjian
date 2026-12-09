import { create } from 'zustand';
import { MsgType } from '@xj/shared/protocol/messages';
import type { AuctionLotView, TerritoryChange, TerritoryUpdatePayload } from '@xj/shared/territory/types';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { bumpVersions } from './territoryLogic';

/**
 * 领地推送状态（M5 任务 15）：TerritoryUpdate（240）按变化种类加版本号，拍品视图另存一份给拍卖大厅即时合并。
 * DataChanged `territory` 走 store 的 dataVersion.territory，窗口两边都监听。
 */
interface TerritoryPushState {
  ver: Record<TerritoryChange, number>;
  /** 最近一次推送带来的拍品（seq 递增，拍卖大厅据此合并） */
  lotPush: { seq: number; lots: AuctionLotView[] };
}

export const useTerritoryPush = create<TerritoryPushState>(() => ({
  ver: { fiefs: 0, auction: 0, tribute: 0, planetDev: 0, settings: 0 },
  lotPush: { seq: 0, lots: [] },
}));

export function onTerritoryUpdate(p: TerritoryUpdatePayload): void {
  const s = useTerritoryPush.getState();
  useTerritoryPush.setState({
    ver: bumpVersions(s.ver, p.changed),
    ...(p.lots?.length ? { lotPush: { seq: s.lotPush.seq + 1, lots: p.lots } } : {}),
  });
}

act.conn.on(MsgType.TerritoryUpdate, (p) => onTerritoryUpdate(p as TerritoryUpdatePayload));

/** 某几种变化的合计版本号（含 DataChanged territory），作为页签重新拉取的依赖 */
export function useTerritoryVersion(...kinds: TerritoryChange[]): number {
  const base = useUi((s) => s.dataVersion.territory);
  const v = useTerritoryPush((s) => kinds.reduce((a, k) => a + s.ver[k], 0));
  return base * 1_000_003 + v;
}
