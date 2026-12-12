import type { RecipeDef } from '@xj/shared/config/types';
import { maxRunsOf } from '@xj/shared/formulas/industry';
import {
  blueprintKeyOf,
  copyTimeS,
  DECRYPTORS,
  inventionChance,
  inventionMaterials,
  inventionOutput,
  inventionTargets,
  inventionTimeS,
  RESEARCH_MAX_LEVEL,
  researchTimeS,
  type ScienceActivity,
} from '@xj/shared/formulas/science';
import { bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import type { ItemRow } from '../db/rows';
import { createItem } from '../db/repos/itemRepo';
import type { GameServer } from '../game';
import { skillsOf } from '../skills/index';
import type { BlueprintRow, JobRow } from './blueprintRepo';
import { logCorpIndustry, outputLocation, returnIndustryItem } from './storage';

export async function createBlueprintCopy(
  game: GameServer, q: Queryable, ownerId: number, stationId: number,
  { product, runs, me = 0, te = 0, replicaOf, at, job }: { product: string; runs: number; me?: number; te?: number; replicaOf?: string | null; at: number; job?: JobRow },
): Promise<void> {
  const key = blueprintKeyOf(game.pack, product);
  if (!key) throw new Error(`缺少 ${product} 的蓝图物品`);
  const location = job ? outputLocation(job) : { ownerId, locationType: 'hangar' as const, locationId: stationId };
  const { id } = await createItem(q, { typeKey: key, quantity: 1, ...location, replicaOf }, 'BUILD_OUT', at);
  await q.query(`insert into blueprint (item_id, is_original, runs_left, material_level, time_level) values ($1, false, $2, $3, $4)`, [id, runs, me, te]);
  if (job?.owner_division_id != null) await logCorpIndustry(q, job, job.owner_division_id, key, 1, 'in', at);
}

/**
 * 科研作业的参数（M4 任务 11）：研究（原件，每次 +1 级，最高 10）、复制（原件，次数不超过品类上限）、发明（标准型 / 改进型拷贝 + 研究数据 + 精密仪器 + 可选推演芯片）。
 * 返回作业的批数、要托管的材料、时间（秒）和作业的“产品”（发明为目标产品）。
 */
export function scienceJob(
  game: GameServer,
  activity: ScienceActivity,
  product: string,
  recipe: RecipeDef,
  bp: BlueprintRow,
  p: { runs: number; decryptor?: string; inventionTarget?:string },
  levels: Record<string, number>,
): { runs: number; materials: Record<string, number>; timeS: number; out: string } {
  if (activity === 'researchME' || activity === 'researchTE') {
    if (!bp.is_original) bail('INVALID_INPUT', { reason: 'copyCannotResearch' });
    const cur = activity === 'researchME' ? bp.material_level : bp.time_level;
    if (cur >= RESEARCH_MAX_LEVEL) bail('INVALID_INPUT', { reason: 'maxLevel' });
    return { runs: 1, materials: {}, timeS: researchTimeS(recipe, activity === 'researchME' ? 'me' : 'te', cur, levels), out: product };
  }
  if (activity === 'copy') {
    if (!bp.is_original) bail('INVALID_INPUT', { reason: 'copyOfCopy' });
    const cap = maxRunsOf(game.pack, product);
    if (!Number.isInteger(p.runs) || p.runs < 1 || p.runs > cap) bail('INVALID_INPUT', { field: 'runs', max: cap });
    return { runs: p.runs, materials: {}, timeS: copyTimeS(recipe, p.runs, levels), out: product };
  }
  // 发明
  if (bp.is_original) bail('INVALID_INPUT', { reason: 'needCopy' });
  const choices=inventionTargets(game.pack,product);
  const target=p.inventionTarget??choices[0];
  if (!target||!choices.includes(target)) bail('INVALID_INPUT', { reason: 'noInventionTarget' });
  if (p.decryptor && !Object.hasOwn(DECRYPTORS, p.decryptor)) bail('INVALID_INPUT', { field: 'decryptor' });
  return { runs: 1, materials: inventionMaterials(game.pack, product, p.decryptor || null), timeS: inventionTimeS(recipe), out: target! };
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
    if (bpItem) await returnIndustryItem(game, q, job, bpItem, now);
  };
  const newCopy = (product: string, runs: number, me: number, te: number) => createBlueprintCopy(game, q, charId, station,
    { product, runs, me, te, replicaOf: bpItem?.replica_of, at: now, job });
  if (job.activity === 'researchME' || job.activity === 'researchTE') {
    const col = job.activity === 'researchME' ? 'material_level' : 'time_level';
    if (bpItem) await q.query(`update blueprint set ${col} = least(${col} + 1, ${RESEARCH_MAX_LEVEL}) where item_id = $1`, [bpItem.id]);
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
  const decryptor = Object.keys(job.materials).find((key) => Object.hasOwn(DECRYPTORS, key)) ?? null;
  const levels = await skillsOf(game).service.levels(charId, q);
  const chance = inventionChance(game.pack, job.product, levels, decryptor, chanceBonus);
  if (rng() >= chance) return { product: job.product, qty: 0, success: false };
  const { runs, me, te } = inventionOutput(game.pack, job.product, decryptor);
  await newCopy(job.product, runs, me, te);
  return { product: job.product, qty: 1, success: true };
}
