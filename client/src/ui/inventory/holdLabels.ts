import type { ShipHoldLocation } from '@xj/shared/asset/types';

export const HOLD_LABELS: Record<ShipHoldLocation, string> = {
  cargo: '货舱',
  oreHold: '矿舱',
  iceHold: '冰舱',
  gasHold: '气舱',
  fuelHold: '燃料舱',
  deployHold: '部署舱',
};

export function labelForHold(reason: unknown): string | undefined {
  if (typeof reason !== 'string' || !Object.hasOwn(HOLD_LABELS, reason)) return undefined;
  return HOLD_LABELS[reason as ShipHoldLocation];
}

const HOLD_RESTRICTIONS = new Map<unknown, string>([
  ['noOreHold', '这艘船没有矿舱'],
  ['noIceHold', '这艘船没有冰舱'],
  ['noGasHold', '这艘船没有气舱'],
  ['noFuelHold', '这艘船没有燃料舱'],
  ['noDeployHold', '这艘船没有部署舱'],
  ['oreOnly', '矿舱只能存放矿石'],
  ['iceOnly', '冰舱只能存放冰块'],
  ['gasOnly', '气舱只能存放气体'],
  ['fuelOnly', '燃料舱只能存放氘晶'],
  ['deployOnly', '部署舱只能存放部署件'],
]);

export const holdRestrictionText = (reason: unknown): string | undefined => HOLD_RESTRICTIONS.get(reason);
