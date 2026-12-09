import { create } from 'zustand';
import type { ItemView } from '@xj/shared/asset/types';
import type { ConfigPack, ImplantSpec } from '@xj/shared/config/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { TrainingAccount, TrainingLedgerEntry, TrainingLedgerPage, TrainingSource } from '@xj/shared/skills/types';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';

/**
 * 植入体与训练点流水的纯逻辑（M4 任务 5、15；《成长、探索与 PvE 设计》1.7、2.1）。
 * 植入体只能停靠时安装，装上后拆不下来（同槽位的旧植入体被销毁）；安装要「神经适配」等级（基础 1、精制 3、卓越 5）。
 */

/** 6 个槽位：学识、战斗、操控、专业、指挥、套装核心（下标 = 槽位 − 1） */
export const IMPLANT_SLOT_NAME = ['学识', '战斗', '操控', '专业', '指挥', '套装核心'] as const;
export const IMPLANT_GRADE_NAME: Record<ImplantSpec['grade'], string> = { basic: '基础', refined: '精制', superior: '卓越' };
export const NEURAL_SKILL = 'neural_adaptation';
/** 学识类植入体的效果 stat（训练速度，百分比） */
export const TRAINING_SPEED_STAT = 'training.speed';

export const slotName = (slot: number): string => IMPLANT_SLOT_NAME[slot - 1] ?? `${slot} 号`;

/** 物品是不是植入体，是的话返回规格 */
export function implantSpecOf(pack: Pick<ConfigPack, 'items'>, typeKey: string): ImplantSpec | null {
  const t = pack.items[typeKey];
  return t?.category === 'implant' && t.implant ? t.implant : null;
}

/** 效果说明：`training.speed +3%`；带条件的写在括号里 */
export function implantEffectText(spec: Pick<ImplantSpec, 'effects' | 'setBonus'>): string {
  const one = (e: { stat: string; value: number; when?: string }) => `${e.stat === TRAINING_SPEED_STAT ? '训练速度' : e.stat}${e.when ? `（${e.when}）` : ''} ${e.value > 0 ? '+' : ''}${e.value}%`;
  const parts = spec.effects.map(one);
  if (spec.setBonus) parts.push(`套装 ${spec.setBonus.pieces} 件：${spec.setBonus.effects.map(one).join('、')}`);
  return parts.join('；') || '—';
}

/**
 * 能不能安装（null = 可以）：要停靠、物品在停靠站（机库或停在站里的舰船货舱，服务器核对）、神经适配等级够、
 * 势力套装只限该势力效忠者（客户端不知道效忠时交给服务器）。
 */
export function implantInstallDisabled(
  pack: Pick<ConfigPack, 'items'>,
  item: Pick<ItemView, 'typeKey' | 'location'>,
  ctx: { dockedStationId: number | null; neuralLevel: number },
): string | null {
  const spec = implantSpecOf(pack, item.typeKey);
  if (!spec) return '不是植入体';
  if (ctx.dockedStationId == null) return '植入体只能在空间站安装，先停靠';
  if (item.location.kind === 'hangar' && item.location.stationId !== ctx.dockedStationId) return '植入体不在当前停靠的空间站';
  if (ctx.neuralLevel < spec.neuralLevel) return `需要「神经适配」${spec.neuralLevel} 级（当前 ${ctx.neuralLevel} 级）`;
  return null;
}

/** 由训练速度反推学识类植入体加成（速度 = 基础 ×（100 + 加成%）/ 100，新手加速另算，见 SkillsView.speedPerHour） */
export function trainingBonusPct(speedPerHour: number, realtimePerHour: number): number {
  if (realtimePerHour <= 0) return 0;
  return Math.round((speedPerHour / realtimePerHour - 1) * 1000) / 10;
}

/** 本次登录安装过的植入体（服务器没有“已安装植入体”查询，见最终报告；按槽位记安装回应） */
export const useImplants = create<{ installed: Record<number, string> }>(() => ({ installed: {} }));

/** 记下一次安装的回应 */
/** SkillsQuery 带回的已装植入体（服务器为准，覆盖本地记录） */
export function hydrateImplants(list: { slot: number; typeKey: string }[] | undefined): void {
  if (list) useImplants.setState({ installed: Object.fromEntries(list.map((x) => [x.slot, x.typeKey])) });
}

export function rememberInstall(slot: number, typeKey: string): void {
  useImplants.setState((s) => ({ installed: { ...s.installed, [slot]: typeKey } }));
}

/** 安装一个植入体（ImplantInstall 408）。成功时提示替换了什么；失败时 act.req 已提示原因。 */
export async function installImplant(pack: Pick<ConfigPack, 'items' | 'names'>, item: Pick<ItemView, 'id' | 'typeKey'>): Promise<boolean> {
  const r = await act.req(MsgType.ImplantInstall, { itemId: item.id });
  if (!r.ok) return false;
  const p = r.payload as { slot: number; replaced: string | null };
  rememberInstall(p.slot, item.typeKey);
  const nm = (k: string) => pack.names[k] ?? k;
  useUi.getState().toast(`已在${slotName(p.slot)}槽安装 ${nm(item.typeKey)}${p.replaced ? `，原有的 ${nm(p.replaced)} 已销毁` : ''}`, 'info');
  return true;
}

// —— 训练点流水 ——

export const ACCOUNT_NAME: Record<TrainingAccount, string> = { reserve: '储备池', starter: '起步池', idle: '闲置时间点', skill: '技能' };

export const SOURCE_NAME: Record<TrainingSource, string> = {
  realtime: '现实时间训练',
  mission: '势力任务',
  daily: '每日委托',
  weekly: '每周军令',
  anomaly: '异常空间',
  raid: '团队空间',
  site: '探索站点',
  scan: '扫描定位',
  mining: '采矿',
  industry: '工业',
  trade: '贸易',
  courier: '运输合同',
  pvp: 'PvP',
  worldEvent: '世界事件',
  war: '战争',
  tutorial: '教程',
  achievement: '成就',
  mentor: '导师奖励',
  firstTemplate: '首次完成任务模板',
  starter: '起步点',
  purchase: '游戏币速训',
  apply: '手动注入',
  idleApply: '闲置时间点注入',
  gm: 'GM',
};

/** 合并一页流水（往前翻时追加在后面，按编号去重，新的在前） */
export function mergeLedger(cur: readonly TrainingLedgerEntry[], page: TrainingLedgerPage): TrainingLedgerEntry[] {
  const seen = new Set(cur.map((e) => e.id));
  return [...cur, ...page.entries.filter((e) => !seen.has(e.id))].sort((a, b) => b.id - a.id);
}

/** 下一页的 beforeId（最旧一条的编号；没有更多为 null） */
export const nextBeforeId = (entries: readonly TrainingLedgerEntry[], more: boolean): number | null => (more && entries.length ? Math.min(...entries.map((e) => e.id)) : null);

/** 流水一行的说明：来源、账户（注入技能时带技能名）、是否计周上限 */
export function ledgerText(pack: Pick<ConfigPack, 'skills'>, e: TrainingLedgerEntry): string {
  const acc = e.account === 'skill' && e.skillKey ? `技能「${pack.skills[e.skillKey]?.name ?? e.skillKey}」` : ACCOUNT_NAME[e.account];
  return `${SOURCE_NAME[e.source] ?? e.source} · ${acc}${e.countsCap ? ' · 计入周上限' : ''}`;
}
