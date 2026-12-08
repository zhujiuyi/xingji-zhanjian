import type { RecipeDef } from '@xj/shared/config/types';
import { maxRunsOf } from '@xj/shared/formulas/industry';
import { bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import type { ItemRow } from '../db/rows';
import { createItem } from '../db/repos/itemRepo';
import type { GameServer } from '../game';
import { skillsOf } from '../skills/index';
import type { BlueprintRow, JobRow } from './blueprintRepo';

export type ScienceActivity = 'researchME' | 'researchTE' | 'copy' | 'invention';
export const SCIENCE_ACTIVITIES: readonly ScienceActivity[] = ['researchME', 'researchTE', 'copy', 'invention'];

/** 研究单级时间系数（《经济与产业设计》4.3，下标 = 目标等级 − 1） */
const ME_COEF = [0.5, 0.8, 1.2, 1.7, 2.3, 3.0, 3.8, 4.7, 5.7, 7.0];
const TE_COEF = [0.4, 0.6, 1.0, 1.4, 1.8, 2.4, 3.0, 3.8, 4.6, 5.6];
const MAX_LEVEL = 10;

/** 推演芯片（4.4）：成功率倍数、次数增减、材料效率增减 */
export const DECRYPTORS: Record<string, { chance: number; runs: number; me: number }> = {
  decryptor_stable: { chance: 1.2, runs: -1, me: 0 },
  decryptor_lean: { chance: 0.9, runs: 0, me: 2 },
  decryptor_mass: { chance: 0.8, runs: 3, me: -1 },
};

/** 发明目标：标准型产品的改进型（upgradeOf 指向它、grade = imp）；改进型拷贝发明出先进型（adv） */
export function inventionTarget(game: GameServer, product: string): string | null {
  const grade = game.pack.modules[product]?.grade ?? game.pack.ships[product]?.grade ?? 'std';
  const want = grade === 'imp' ? 'adv' : grade === 'std' ? 'imp' : null;
  if (!want) return null;
  const all = [...Object.values(game.pack.modules), ...Object.values(game.pack.ships)] as { key: string; upgradeOf?: string; grade?: string }[];
  return all.find((t) => t.upgradeOf === product && t.grade === want && game.pack.recipes[t.key])?.key ?? null;
}

const blueprintKeyOf = (game: GameServer, product: string) => Object.values(game.pack.items).find((i) => i.category === 'blueprint' && i.blueprintOf === product)?.key ?? null;

/**
 * 科研作业的参数（M4 任务 11）：研究（原件，每次 +1 级，最高 10）、复制（原件，次数不超过品类上限）、发明（标准型 / 改进型拷贝 + 研究数据 + 精密仪器 + 可选推演芯片）。
 * 返回作业的批数、要托管的材料、时间（秒）和作业的“产品”（发明为目标产品）。
 */
export async function scienceJob(
  game: GameServer,
  q: Queryable,
  charId: number,
  activity: ScienceActivity,
  product: string,
  recipe: RecipeDef,
  bp: BlueprintRow,
  p: { runs: number; decryptor?: string },
): Promise<{ runs: number; materials: Record<string, number>; timeS: number; out: string }> {
  const sk = skillsOf(game);
  const researchLv = await sk.levelOf(charId, 'research', q);
  const speed = 1 - 0.05 * researchLv;
  if (activity === 'researchME' || activity === 'researchTE') {
    if (!bp.is_original) bail('INVALID_INPUT', { reason: 'copyCannotResearch' });
    const cur = activity === 'researchME' ? bp.material_level : bp.time_level;
    if (cur >= MAX_LEVEL) bail('INVALID_INPUT', { reason: 'maxLevel' });
    const coef = (activity === 'researchME' ? ME_COEF : TE_COEF)[cur];
    return { runs: 1, materials: {}, timeS: Math.max(60, Math.round(recipe.timeS * coef * speed)), out: product };
  }
  if (activity === 'copy') {
    if (!bp.is_original) bail('INVALID_INPUT', { reason: 'copyOfCopy' });
    const cap = maxRunsOf(game.pack, product);
    if (!Number.isInteger(p.runs) || p.runs < 1 || p.runs > cap) bail('INVALID_INPUT', { field: 'runs', max: cap });
    return { runs: p.runs, materials: {}, timeS: Math.max(60, Math.round(recipe.timeS * 0.3 * p.runs * speed)), out: product };
  }
  // 发明
  if (bp.is_original) bail('INVALID_INPUT', { reason: 'needCopy' });
  const target = inventionTarget(game, product);
  if (!target || !blueprintKeyOf(game, target)) bail('INVALID_INPUT', { reason: 'noInventionTarget' });
  if (p.decryptor && !DECRYPTORS[p.decryptor]) bail('INVALID_INPUT', { field: 'decryptor' });
  const ship = game.pack.ships[product];
  const classK = ship ? ({ frigate: 1, destroyer: 2, cruiser: 3, battlecruiser: 5, battleship: 8 } as Record<string, number>)[ship.class] ?? 10 : 0;
  const materials: Record<string, number> = ship ? { research_data: classK * 20, precision_instrument: Math.min(10, Math.max(2, classK)) } : { research_data: 10, precision_instrument: 1 };
  if (p.decryptor) materials[p.decryptor] = 1;
  return { runs: 1, materials, timeS: Math.max(3600, Math.round(recipe.timeS * 1.5)), out: target! };
}

/** 交付科研作业：研究升级、复制出拷贝、发明按成功率出改进型拷贝（失败输入全部消耗） */
export async function deliverScience(
  game: GameServer,
  q: Queryable,
  job: JobRow,
  bpItem: ItemRow | null,
  now: number,
  rng: () => number = Math.random,
  /** 发明成功率加成（绝对值；玩家空间站所在星球的科研开发，M5 任务 12） */
  chanceBonus = 0,
): Promise<{ product: string; qty: number; success: boolean }> {
  const charId = job.character_id;
  const station = job.station_id;
  const bpRow = bpItem ? ((await q.query<BlueprintRow>(`select * from blueprint where item_id = $1 for update`, [bpItem.id]))[0] ?? null) : null;
  const release = async () => {
    if (bpItem) await game.assets.releaseFromEscrow(q, bpItem, 1, { kind: 'hangar', stationId: station }, charId, 'JOB');
  };
  const newCopy = async (product: string, runs: number, me: number, te: number) => {
    const key = blueprintKeyOf(game, product)!;
    const it = await createItem(q, { typeKey: key, quantity: 1, ownerId: charId, locationType: 'hangar', locationId: station }, 'BUILD_OUT', now);
    await q.query(`insert into blueprint (item_id, is_original, runs_left, material_level, time_level) values ($1, false, $2, $3, $4)`, [it.id, runs, me, te]);
  };
  if (job.activity === 'researchME' || job.activity === 'researchTE') {
    const col = job.activity === 'researchME' ? 'material_level' : 'time_level';
    if (bpItem) await q.query(`update blueprint set ${col} = least(${col} + 1, ${MAX_LEVEL}) where item_id = $1`, [bpItem.id]);
    await release();
    return { product: job.product, qty: 1, success: true };
  }
  if (job.activity === 'copy') {
    await newCopy(job.product, job.runs, bpRow?.material_level ?? 0, bpRow?.time_level ?? 0);
    await release();
    return { product: job.product, qty: 1, success: true };
  }
  // 发明：输入的拷贝消耗掉
  if (bpItem) await game.assets.takeFrom(q, bpItem, 1, 'JOB', null, { type: 'job', id: job.id });
  const dec = Object.keys(job.materials).find((k) => DECRYPTORS[k]);
  const d = dec ? DECRYPTORS[dec] : { chance: 1, runs: 0, me: 0 };
  const isShip = !!game.pack.ships[job.product];
  const advanced = (game.pack.modules[job.product]?.grade ?? game.pack.ships[job.product]?.grade) === 'adv';
  const levels = await skillsOf(game).service.levels(charId, q);
  const skillK = 1 + 0.02 * (levels.invention ?? 0) + 0.02 * Math.max(levels.hull_engineering ?? 0, levels.weapon_engineering ?? 0, levels.propulsion_engineering ?? 0, levels.electronics_engineering ?? 0);
  const chance = Math.min(1, (advanced ? 0.18 : isShip ? 0.25 : 0.35) * skillK * d.chance + chanceBonus);
  if (rng() >= chance) return { product: job.product, qty: 0, success: false };
  const cls = game.pack.ships[job.product]?.class;
  let runs = isShip ? (cls === 'frigate' || cls === 'destroyer' ? 3 : 1) : 10;
  if (advanced) runs = Math.max(1, Math.floor(runs / 2));
  runs = Math.max(1, runs + d.runs);
  await newCopy(job.product, runs, Math.max(0, 2 + d.me), 4);
  return { product: job.product, qty: 1, success: true };
}
