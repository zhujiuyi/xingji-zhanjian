import type { ConfigPack } from '@xj/shared/config/types';
import type { BlueprintView, IndustryStartPayload, ScienceStationView } from '@xj/shared/econ/types';
import { engineeredTimeS, facilityFee, maxRunsOf } from '@xj/shared/formulas/industry';
import type { RelicActivity } from '@xj/shared/formulas/relic';
import {
  copyTimeS,
  DECRYPTORS,
  inventionChance,
  inventionMaterials,
  inventionOutput,
  inventionTargetOf,
  inventionTimeS,
  RESEARCH_MAX_LEVEL,
  researchTimeS,
  type ScienceActivity,
} from '@xj/shared/formulas/science';
import type { ErrorCode } from '@xj/shared/protocol/errors';
import { industryErrorText, playerStationFee, type BlueprintOption, type MaterialRow } from './industryState';

export const SCIENCE_NAME: Record<ScienceActivity | RelicActivity, string> = {
  researchME: '研究材料效率',
  researchTE: '研究时间效率',
  copy: '复制',
  invention: '发明',
  relicIdentify: '遗物鉴定',
  relicReverse: '遗物逆向',
};

type Pack = Pick<ConfigPack, 'items' | 'ships' | 'modules' | 'economy' | 'recipes' | 'names'>;
type Levels = Record<string, number>;

const nameOf = (pack: Pick<ConfigPack, 'names'>, key: string): string => pack.names[key] ?? key;

/**
 * 这份蓝图能不能做这种科研（null = 可以）：研究、复制要原件；研究到 10 级为止；发明要拷贝且有发明目标。
 * 站点范围、作业中等通用原因已经在 `blueprintOptions` 的 disabled 里。
 */
export function scienceDisabled(pack: Pack, bp: Pick<BlueprintView, 'product' | 'isOriginal' | 'me' | 'te'>, activity: ScienceActivity): string | null {
  if (!pack.recipes[bp.product]) return '这个产品没有配方';
  if (activity === 'invention') {
    if (bp.isOriginal) return '发明要用拷贝';
    return inventionTargetOf(pack, bp.product) ? null : '没有可发明的型号';
  }
  if (!bp.isOriginal) return activity === 'copy' ? '拷贝不能再复制' : '拷贝不能研究';
  if (activity === 'researchME' && bp.me >= RESEARCH_MAX_LEVEL) return '材料效率已到 10 级';
  if (activity === 'researchTE' && bp.te >= RESEARCH_MAX_LEVEL) return '时间效率已到 10 级';
  return null;
}

/**
 * 科研页的蓝图列表：在 `blueprintOptions` 的结果上只保留适用的蓝图（研究页列原件，发明页列拷贝），
 * 再按这种科研的条件补不可用原因；可用的排在前面。
 */
export function scienceOptions(pack: Pack, opts: readonly BlueprintOption[], activity: ScienceActivity): BlueprintOption[] {
  const wantOriginal = activity !== 'invention';
  return opts
    .filter((o) => o.bp.isOriginal === wantOriginal)
    .map((o) => {
      // 制造口径的“不能制造”不适用于科研，其余原因（作业中、远程范围、没有工业服务）保留
      const base = o.disabled === '这个产品不能制造' || o.disabled === '需要在有船坞的玩家空间站开工' ? null : o.disabled;
      return { ...o, disabled: base ?? scienceDisabled(pack, o.bp, activity) };
    })
    .sort((a, b) => Number(!!a.disabled) - Number(!!b.disabled));
}

export interface SciencePreview {
  activity: ScienceActivity;
  /** 复制的次数（研究、发明为 1） */
  runs: number;
  /** 复制次数上限 */
  maxRuns: number;
  timeS: number;
  fee: number;
  rows: MaterialRow[];
  missingKinds: number;
  /** 研究：目标等级 */
  targetLevel: number | null;
  /** 发明：目标产品、成功率、成功产出 */
  invention: { target: string; targetName: string; chance: number; output: { runs: number; me: number; te: number } } | null;
  blocked: string | null;
}

/**
 * 科研预览使用蓝图所在空间站的库存和玩家空间站的实际开工参数。
 */
export function sciencePreview(
  pack: Pack,
  opt: Pick<BlueprintOption, 'bp' | 'disabled'>,
  activity: ScienceActivity,
  runs: number,
  levels: Levels,
  stock: Record<string, number> | null,
  wallet: number,
  decryptor: string | null = null,
  ps: ScienceStationView | null = null,
  selectedTarget?:string,
): SciencePreview | null {
  const recipe = pack.recipes[opt.bp.product];
  if (!recipe) return null;
  const maxRuns = activity === 'copy' ? maxRunsOf(pack, opt.bp.product) : 1;
  const r = activity === 'copy' ? Math.max(1, Math.min(maxRuns, Math.floor(runs) || 1)) : 1;
  let timeS =
    activity === 'researchME' ? researchTimeS(recipe, 'me', opt.bp.me, levels) : activity === 'researchTE' ? researchTimeS(recipe, 'te', opt.bp.te, levels) : activity === 'copy' ? copyTimeS(recipe, r, levels) : inventionTimeS(recipe);
  const station = ps && ps.stationId === opt.bp.stationId ? ps : null;
  if (station) timeS = engineeredTimeS(timeS, station.timeReduction, station.researchTime);
  const basePrice = pack.items[opt.bp.product]?.basePrice ?? 0;
  const fee = station ? playerStationFee(basePrice, 1, station).total : facilityFee(basePrice, 1, pack.economy);
  const mats = activity === 'invention' ? inventionMaterials(pack, opt.bp.product, decryptor) : {};
  const rows = Object.entries(mats).map(([key, need]): MaterialRow => {
    const have = stock ? (stock[key] ?? 0) : null;
    return { key, name: nameOf(pack, key), need, have, missing: have == null ? 0 : Math.max(0, need - have) };
  });
  const missingKinds = rows.filter((x) => x.missing > 0).length;
  let invention: SciencePreview['invention'] = null;
  if (activity === 'invention') {
    const target = selectedTarget??inventionTargetOf(pack, opt.bp.product);
    if (target) {
      invention = {
        target,
        targetName: nameOf(pack, target),
        chance: inventionChance(pack, target, levels, decryptor, station?.inventionChance),
        output: inventionOutput(pack, target, decryptor),
      };
    }
  }
  const targetLevel = activity === 'researchME' ? opt.bp.me + 1 : activity === 'researchTE' ? opt.bp.te + 1 : null;
  let blocked: string | null = opt.disabled ?? scienceDisabled(pack, opt.bp, activity);
  if (!blocked && missingKinds > 0) blocked = `缺 ${missingKinds} 种材料`;
  if (!blocked && fee > wallet) blocked = '余额不足';
  return { activity, runs: r, maxRuns, timeS, fee, rows, missingKinds, targetLevel, invention, blocked };
}

/** 开工请求的负载（研究、发明的批数固定 1） */
export function sciencePayload(bpItemId: number, activity: ScienceActivity, runs: number, decryptor: string | null): IndustryStartPayload {
  const p: IndustryStartPayload = { blueprintItemId: bpItemId, runs: activity === 'copy' ? runs : 1, activity };
  if (activity === 'invention' && decryptor) p.decryptor = decryptor;
  return p;
}

/** 科研失败的中文提示：先处理科研特有的原因，其余交给工业通用提示 */
export function scienceErrorText(pack: Pick<ConfigPack, 'names'>, code: ErrorCode | undefined, params: Record<string, unknown> = {}): string {
  if (code === 'INVALID_INPUT') {
    const reason = params.reason;
    if (reason === 'copyCannotResearch') return '拷贝不能研究，要用原件';
    if (reason === 'maxLevel') return '已经研究到 10 级';
    if (reason === 'copyOfCopy') return '拷贝不能再复制，要用原件';
    if (reason === 'needCopy') return '发明要用拷贝，不能用原件';
    if (reason === 'noInventionTarget') return '这个型号没有可发明的改进型';
    if (params.field === 'decryptor') return '推演芯片不对';
    if (params.field === 'activity') return '服务器不认这种作业';
  }
  return industryErrorText(pack, code, params);
}

/** 机库里有的推演芯片（key → 数量） */
export function decryptorsInStock(stock: Record<string, number> | null): { key: string; qty: number | null }[] {
  return Object.keys(DECRYPTORS).map((key) => ({ key, qty: stock ? (stock[key] ?? 0) : null }));
}
