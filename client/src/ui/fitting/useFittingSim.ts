import {designOf} from '@xj/shared/tech/spec';
import { useCallback, useState } from 'react';
import type { ConfigPack } from '@xj/shared/config/types';
import type { FittedSlots } from '@xj/shared/formulas/fitting';
import { normalizeSlots } from './fittingLogic';

export interface SimState {
  on: boolean;
  shipType: string;
  slots: FittedSlots;
}

/** 模拟模式默认舰船：没有真实舰船时用长戟。 */
const DEFAULT_SIM_SHIP = 'long_ji';

/**
 * 模拟模式（M1 任务 14）：开关打开后不发请求，只在本地用 validateFitting + fittingStats 试装，可选任何舰船和模块；
 * 打开时从当前真实装配复制一份；关闭后回到真实装配。
 */
export function useFittingSim(pack: ConfigPack, real: { shipType: string | null; slots: FittedSlots | null }) {
  const [sim, setSim] = useState<SimState>(() => ({ on: false, shipType: DEFAULT_SIM_SHIP, slots: normalizeSlots(pack.ships[DEFAULT_SIM_SHIP], null) }));

  const setOn = useCallback(
    (on: boolean) => {
      if (!on) return setSim((s) => ({ ...s, on: false }));
      const type = real.shipType && pack.ships[real.shipType] ? real.shipType : DEFAULT_SIM_SHIP;
      setSim({ on: true, shipType: type, slots: normalizeSlots(pack.ships[type], type === real.shipType ? real.slots : null) });
    },
    [pack, real.shipType, real.slots],
  );

  /** 换舰船：槽位清空。 */
  const setShipType = useCallback((shipType: string) => setSim((s) => ({ ...s, shipType, slots: designOf(shipType)===designOf(s.shipType)?s.slots:normalizeSlots(pack.ships[shipType], null) })), [pack]);
  const setSlots = useCallback((slots: FittedSlots) => setSim((s) => ({ ...s, slots })), []);
  /** 载入方案到模拟（换成方案的舰船）。 */
  const load = useCallback(
    (shipType: string, slots: FittedSlots) => {
      if (!pack.ships[shipType]) return;
      setSim({ on: true, shipType, slots: normalizeSlots(pack.ships[shipType], slots) });
    },
    [pack],
  );

  return { sim, setOn, setShipType, setSlots, load };
}
