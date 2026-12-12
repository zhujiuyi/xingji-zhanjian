import {designKey,designOf} from '@xj/shared/tech/spec';
import type { ConfigPack, FactionKey, ModuleType, NpcGroup, ShipClassKey, ShipType } from '@xj/shared/config/types';
import type { SalvagePoolEntry, WreckConfig, WreckSize } from '@xj/shared/wreck/config';
import type { WreckOwner } from '@xj/shared/wreck/types';
import { decodeFleetOwner, NPC_FLEET_OWNER_BASE } from '@xj/shared/military/types';

const SIZE_OF: Record<ShipClassKey, WreckSize> = {
  frigate: 'small', destroyer: 'small', capsule: 'small',
  cruiser: 'medium', battlecruiser: 'medium', industrial: 'medium', mining: 'medium', transport: 'medium',
  battleship: 'large', freighter: 'large',
  carrier: 'capital', dreadnought: 'capital', supercarrier: 'capital', titan: 'capital', miningCapital: 'capital',
};

export interface WreckHull {
  size: WreckSize;
  energy: boolean;
  shield: boolean;
  group?: NpcGroup;
  researchFaction?: FactionKey;
}

export interface WreckProduct {
  typeKey: string;
  quantity: number;
}

export function wreckHull(ship: ShipType, fitted: readonly ModuleType[], group?: NpcGroup): WreckHull {
  const energy = ship.faction === 'yaoguang' || fitted.some((m) => {
    const d = m.damage;
    return m.family === 'turret' && d != null && d.therm > d.kin + d.exp + d.cor;
  });
  return {
    size: SIZE_OF[ship.class],
    energy,
    shield: ship.route === 'huidun' || ship.attributes.shieldHp > ship.attributes.armorHp,
    ...(group ? { group } : {}),
    ...(ship.faction ? { researchFaction: ship.faction } : {}),
  };
}

export function wreckOwnerOfFleet(ownerId: number | null): WreckOwner | null {
  if (ownerId == null || ownerId === 0) return null;
  const tag = ownerId > 0 ? 'character' : -ownerId >= NPC_FLEET_OWNER_BASE ? 'npcFaction' : 'playerFaction';
  const owner = decodeFleetOwner(tag, ownerId);
  if (!owner) return null;
  return owner.type === 'npcFaction' ? { type: 'npc', key: owner.faction } : owner;
}

/** 同等伤害时按角色号稳定排序。 */
export function wreckOwnerOfDamage(attackers: readonly { charId: number; damage: number }[], fallback: WreckOwner | null): WreckOwner | null {
  let top: { charId: number; damage: number } | undefined;
  for (const hit of attackers) {
    if (hit.charId <= 0 || hit.damage <= 0) continue;
    if (!top || hit.damage > top.damage || (hit.damage === top.damage && hit.charId < top.charId)) top = hit;
  }
  return top ? { type: 'character', id: top.charId } : fallback;
}

const pickInt = ({ min, max }: { min: number; max: number }, rng: () => number) => min + Math.floor((max - min + 1) * rng());

function pick(pool: readonly SalvagePoolEntry[], rng: () => number): number {
  let roll = rng() * pool.reduce((sum, e) => sum + e.weight, 0);
  return pool.findIndex((e) => (roll -= e.weight) < 0);
}

export function salvageChance(cfg: WreckConfig, size: WreckSize, level: number, hullBonus: number, toolBonus: number): number {
  return Math.min(1, Math.max(0, cfg.sizes[size].chance + cfg.salvageChancePerLevel * level + (hullBonus + toolBonus) / 100));
}

/** 每次成功抽出不同种类；原住阵营替换普通打捞池。 */
export function rollSalvage(cfg: WreckConfig, hull: WreckHull, rng: () => number): WreckProduct[] {
  const size = cfg.sizes[hull.size];
  const native = hull.group === 'keeper' || hull.group === 'swarm' ? cfg.nativeSalvage[hull.group] : undefined;
  const pool = native ? [...native.pool] : cfg.commonSalvage.map((e) => ({ ...e, weight: e.weight * size.commonWeight }));
  if (!native && size.specialtyWeight > 0) {
    const weight = hull.energy && hull.shield ? size.specialtyWeight / 2 : size.specialtyWeight;
    if (hull.energy) pool.push({ typeKey: cfg.specialtySalvage.energy, weight });
    if (hull.shield) pool.push({ typeKey: cfg.specialtySalvage.shield, weight });
  }
  if (!native && size.fireControlWeight > 0) pool.push({ typeKey: cfg.specialtySalvage.fireControl, weight: size.fireControlWeight });
  const products: WreckProduct[] = [];
  const count = Math.min(pool.length, pickInt(native?.rolls ?? size.rolls, rng));
  for (let i = 0; i < count; i++) {
    const [entry] = pool.splice(pick(pool, rng), 1);
    products.push({ typeKey: entry.typeKey, quantity: pickInt(size.quantity, rng) });
  }
  if (hull.researchFaction) products.push({ typeKey: cfg.research.items[hull.researchFaction], quantity: pickInt(cfg.research.amount, rng) });
  return products;
}

/** 数值结算中的势力舰船有配置装配，战利品只从弹药和标准／改进型模块中抽取。 */
export function rollNpcFleetLoot(
  cfg: WreckConfig, pack: Pick<ConfigPack, 'modules'>, size: WreckSize, shipClass: ShipClassKey,
  fitted: readonly ModuleType[], multiplier: number, rng: () => number,
): WreckProduct[] {
  // NPC 的舰载模板只决定灰色型号，不复制品质和工业序号。
  const standard = new Set(fitted.filter(m=>m.slotType!=='rig' && (m.grade==null||m.grade==='std')).map(m=>designOf(m.key)));
  const improved = [...standard].flatMap(key=>{
    const t=pack.modules[key]?.tech;
    const m=t&&t.tier<5?pack.modules[designKey(t.series,t.tier+1)]:pack.modules[key+'_imp'];
    return m?[m]:[];
  });
  const { ammo, ammoWeight, standardWeight, improvedWeight } = cfg.npcLoot;
  const pool: SalvagePoolEntry[] = [{ typeKey: ammo, weight: ammoWeight }];
  if (standardWeight > 0) for (const typeKey of standard) pool.push({ typeKey, weight: standardWeight / standard.size });
  if (improvedWeight > 0) for (const m of improved) pool.push({ typeKey: m.key, weight: improvedWeight / improved.length });
  const products: WreckProduct[] = [];
  // 战巡的掉落次数介于巡洋和战列之间，打捞归中型。
  const rolls = cfg.sizes[size].npcLootRolls + Number(shipClass === 'battlecruiser');
  for (let i = 0; i < rolls; i++) {
    const { typeKey } = pool[pick(pool, rng)];
    const quantity = Math.floor(multiplier) + Number(rng() < multiplier % 1);
    if (quantity > 0) products.push({ typeKey, quantity });
  }
  return products;
}
