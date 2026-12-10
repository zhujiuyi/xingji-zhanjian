import type { ShipStatePayload } from '@xj/shared/protocol/messages';
import type { RackLayout } from '@xj/shared/settings/interface';
import { loadConfigPack } from '@xj/shared/config/pack';
import { useDesktop } from '../state/desktop';
import { useUi } from '../state/store';
import { saveInterface } from './interfaceSettings';

const pack = loadConfigPack();
export function rackLayout(ship: number): RackLayout {
  return useDesktop.getState().prefs.racks?.[String(ship)] ?? { order: [], split: [], single: [] };
}
export function rackGroups(ship: Pick<ShipStatePayload, 'modules'>, layout: RackLayout): { weapon: number[][]; active: number[][] } {
  const result: { weapon: number[][]; active: number[][] } = { weapon: [], active: [] };
  const groups = new Map<string, number[]>();
  const rank = (slot: number) => {
    const i = layout.order.indexOf(slot);
    return i < 0 ? 100 + slot : i;
  };
  const modules = [...ship.modules].sort((a, b) => rank(a.slot) - rank(b.slot));
  for (const m of modules) {
    const type = pack.modules[m.key];
    if (!type) continue;
    if (type.slotType !== 'weapon') {
      if (type.slotType === 'active') result.active.push([m.slot]);
      continue;
    }
    const same = layout.split.includes(m.key) ? undefined : groups.get(m.key);
    if (same) same.push(m.slot);
    else {
      const group = [m.slot];
      groups.set(m.key, group);
      result.weapon.push(group);
    }
  }
  return result;
}
export function groupFor(slot: number) {
  const ship = useUi.getState().shipState;
  if (!ship) return [slot];
  const rows = rackGroups(ship, rackLayout(ship.shipId));
  return [...rows.weapon, ...rows.active].find((slots) => slots.includes(slot)) ?? [slot];
}
export function editRack(ship: ShipStatePayload, change: Partial<RackLayout>) {
  return saveInterface({ action: 'rack', ship: ship.shipId, rack: { ...rackLayout(ship.shipId), ...change } });
}
export function reorderRack(ship: ShipStatePayload, from: number, to: number) {
  const a = ship.modules.find((m) => m.slot === from),
    b = ship.modules.find((m) => m.slot === to);
  if (!a || !b || from === to || pack.modules[a.key]?.slotType !== pack.modules[b.key]?.slotType) return;
  const groups = rackGroups(ship, rackLayout(ship.shipId));
  const order = [...groups.weapon, ...groups.active];
  const src = order.find((g) => g.includes(from)),
    dst = order.find((g) => g.includes(to));
  if (!src || !dst || src === dst) return;
  const old = order.indexOf(dst);
  order.splice(order.indexOf(src), 1);
  order.splice(old, 0, src);
  void editRack(ship, { order: order.flat() });
}
