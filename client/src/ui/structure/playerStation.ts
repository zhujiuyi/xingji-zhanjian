import { useEffect } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { structureIdOfStation } from '@xj/shared/formulas/structure';
import { useUi } from '../../state/store';
import { playerStationButtons, playerStationInfo, type PlayerStationButton, type PlayerStationInfo } from './structureLogic';
import { loadMyStructures, registerClientPlayerStation, useStructures } from './structureState';

const pack = loadConfigPack();

/**
 * 停靠中的玩家空间站（编号 ≥ 61,000,000，客户端星图里没有）：站名、业主、状态和按建筑功能的服务竖栏。
 * 信息来源：本军团建筑列表（StructureQuery）> 停靠前在太空里见过的快照 > 未知（显示“玩家空间站 #编号”）。
 * 同时把它登记进客户端星图（不可枚举），市场、工业等窗口按编号查得到。不是玩家空间站返回 null。
 */
export function usePlayerStation(stationId: number | null): { info: PlayerStationInfo; buttons: PlayerStationButton[] } | null {
  const sid = stationId != null ? structureIdOfStation(stationId) : null;
  const mine = useStructures((s) => (sid != null ? s.views[sid] : undefined));
  const seen = useStructures((s) => (sid != null ? s.seen[sid] : undefined));
  const systemId = useUi((s) => s.location?.systemId ?? null);
  useEffect(() => {
    if (sid != null) void loadMyStructures();
  }, [sid]);
  const info = sid != null ? playerStationInfo(stationId!, { mine, seen }, pack) : null;
  useEffect(() => {
    if (info) registerClientPlayerStation(info, systemId);
  }, [info?.stationId, info?.name, info?.state, info?.typeKey, systemId]);
  return info ? { info, buttons: playerStationButtons(info.functions, info.state) } : null;
}
