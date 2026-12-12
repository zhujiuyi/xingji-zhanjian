import { identifiedRelic, identifyTimeS, relicChance, type RelicActivity } from '@xj/shared/formulas/relic';
import { DECRYPTORS } from '@xj/shared/formulas/science';
import { bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { locKey } from '../db/repos/itemRepo';
import type { GameServer } from '../game';
import { skillsOf } from '../skills/index';
import { lockJobItems, type JobRow } from './blueprintRepo';
import { createBlueprintCopy } from './science';

export function relicTerms(game: GameServer, activity: RelicActivity, key: string, levels: Record<string, number>, decryptor?: string) {
  const config = game.pack.relic;
  if (!config) return bail('INVALID_INPUT', { reason: 'noRelicResearch' });
  if (activity === 'relicIdentify') {
    const grade = config.grades[key];
    if (!grade) return bail('INVALID_INPUT', { reason: 'unidentifiedRelicRequired' });
    if (!(levels.archaeology >= 1)) bail('SKILL_REQUIRED', { skill: 'archaeology', level: 1, have: levels.archaeology ?? 0 });
    return { fee: grade.identifyFee, timeS: identifyTimeS(game.pack, config, levels), materials: {} as Record<string, number> };
  }

  const relic = identifiedRelic(config, key);
  if (!relic) return bail('INVALID_INPUT', { reason: 'identifiedRelicRequired' });
  for (const skill of ['reverse_engineering', relic.category.skill]) {
    if (!(levels[skill] >= 1)) bail('SKILL_REQUIRED', { skill, level: 1, have: levels[skill] ?? 0 });
  }
  if (decryptor != null && !Object.hasOwn(DECRYPTORS, decryptor)) bail('INVALID_INPUT', { field: 'decryptor' });
  const materials: Record<string, number> = { research_data: relic.grade.data };
  if (decryptor) materials[decryptor] = 1;
  return { fee: 0, timeS: relic.grade.timeS, materials };
}

const choose = <T>(items: readonly T[], rng: () => number): T => items[Math.floor(rng() * items.length)];

/** 鉴定产出带类别的遗物，逆向产出有限次蓝图。失败退回一半数据，向下取整。 */
export async function deliverRelic(game: GameServer, q: Queryable, job: JobRow, now: number, rng: () => number): Promise<{ product: string; qty: number; notice: string }> {
  const config = game.pack.relic;
  if (!config) throw new Error(`遗物作业 ${job.id} 缺少配置`);
  const charId = job.character_id;
  const stationId = job.station_id;
  const hangar = { kind: 'hangar' as const, stationId };
  const ref = { type: 'job', id: job.id };
  const put = (key: string, units: number) => game.assets.putInto(q, charId, { type_key: key, bound: false, packaged: false }, units, hangar, 'BUILD_OUT', locKey('industry', job.id));
  for (const item of await lockJobItems(q, job.id)) await game.assets.takeFrom(q, item, item.quantity, 'BUILD_IN', null, ref);

  if (job.activity === 'relicIdentify') {
    const grade = config.grades[job.product];
    if (!grade) throw new Error(`作业 ${job.id} 的未鉴定遗物没有配置`);
    const product = choose(Object.values(grade.identified), rng);
    await put(product, 1);
    return { product, qty: 1, notice: `鉴定完成，获得${game.pack.names[product]}。` };
  }

  const relic = identifiedRelic(config, job.product);
  if (!relic) throw new Error(`作业 ${job.id} 的已鉴定遗物没有配置`);
  const chip = Object.keys(job.materials).find((key) => Object.hasOwn(DECRYPTORS, key));
  const levels = await skillsOf(game).service.levels(charId, q);
  if (rng() >= relicChance(game.pack, config, relic.grade, relic.category, levels, chip)) {
    const refund = Math.floor((job.materials.research_data ?? 0) / 2);
    if (refund > 0) await put('research_data', refund);
    return { product: job.product, qty: 0, notice: `遗物逆向失败，返还 ${refund} 点通用研究数据。` };
  }

  const product = choose(relic.category.products, rng);
  const archive='archive_'+Object.keys(config.categories).find(k=>config.categories[k].products.includes(product));
  await put(archive,1);
  const { min, max } = relic.grade.runs;
  const runs = min + Math.floor(rng() * (max - min + 1));
  await createBlueprintCopy(game, q, charId, stationId, { product, runs, at: now });
  return { product, qty: 1, notice: `遗物逆向成功，获得${game.pack.names[archive]}和${game.pack.names[product]}蓝图拷贝，可制造 ${runs} 次。` };
}
