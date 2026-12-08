import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer, Reply } from '../game';

/**
 * 修理定价（“已拍板的问题”1，回收代码 S18）：维修费 = 舰体基准价 × 2% ×（装甲损失比例 × 0.5 + 结构损失比例 × 0.5），
 * 向上取整，有损伤时至少 100 币；护盾不收费、模块不计。计算在 `@xj/shared/formulas/economy` 的 repairCost，
 * 扣款和修满在 FittingService.repair 的同一事务里。这里登记消息处理器：
 * - RepairQuote = 351 → { cost }（只读）
 * - RepairShip = 317（接管 M1 的免费修理）→ { cost }；余额不足回 NOT_ENOUGH_MONEY {need}
 */

/** 空间站是否提供“维修”服务（星图空间站 → 配置 stationType.services）。 */
export function canRepairAt(game: GameServer): (stationId: number) => boolean {
  return (stationId) => {
    const st = game.map.stations[stationId];
    const type = st ? game.pack.stations[st.stationType] : undefined;
    return !!type?.services.includes('repair');
  };
}

const badShip = (): Reply => ({ err: { code: 'INVALID_INPUT', params: { field: 'shipId' } } });

export function registerRepair(game: GameServer): void {
  game.registerHandler(
    MsgType.RepairQuote,
    async (s, p) => {
      const shipId = p.shipId as number;
      if (!Number.isSafeInteger(shipId)) return badShip();
      const r = await game.fitting.repairQuote(s.characterId, shipId);
      return 'code' in r ? { err: r } : { err: null, payload: r };
    },
    { readOnly: true },
  );

  game.registerHandler(MsgType.RepairShip, async (s, p) => {
    const shipId = p.shipId as number;
    if (!Number.isSafeInteger(shipId)) return badShip();
    const r = await game.fitting.repair(s.characterId, shipId, { canRepairAt: canRepairAt(game), at: game.now() });
    if ('code' in r) return { err: r };
    game.push(s.characterId, r.cost > 0 ? ['ships', 'wallet'] : ['ships']);
    return { err: null, payload: r };
  });
}
