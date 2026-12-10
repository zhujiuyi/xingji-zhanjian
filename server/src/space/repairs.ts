import { REMOTE_REPAIR_FRACTION_PER_SECOND, type Layer } from '@xj/shared/formulas/combat';
import type { ShipEntity, StructureEntity } from './entity';
import type { StarSystem } from './starSystem';

const budgets = new WeakMap<ShipEntity | StructureEntity, { second: number; applied: Partial<Record<Layer, number>> }>();

export function remoteRepair(sys: StarSystem, source: ShipEntity, target: ShipEntity | StructureEntity, layer: Layer, amount: number): number {
  if (amount <= 0 || target.destroyed || sys.combat.pendingDeaths?.has(target.id)) return 0;
  if (target.kind === 'structure' && !sys.siege.canRepairDevice(target, source)) return 0;
  const second = Math.floor(sys.time);
  let budget = budgets.get(target);
  if (!budget || budget.second !== second) {
    budget = { second, applied: {} };
    budgets.set(target, budget);
  }
  const max = target.hpMax[layer];
  const used = budget.applied[layer] ?? 0;
  const repaired = Math.min(amount, max - target.hp[layer], max * REMOTE_REPAIR_FRACTION_PER_SECOND - used);
  if (repaired <= 0) return 0;
  target.hp[layer] += repaired;
  budget.applied[layer] = used + repaired;
  if (target.kind === 'structure') {
    target.dirty = true;
    sys.siege.host?.onDamaged(sys, target, null);
  } else {
    if (target.battleTotals) target.battleTotals.repaired += repaired;
    sys.threats.noteRepair(sys, source, target, repaired);
  }
  return repaired;
}
