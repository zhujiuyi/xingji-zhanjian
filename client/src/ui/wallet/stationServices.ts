import type { RepairQuoteView } from '@xj/shared/econ/types';
import type { ErrorCode } from '@xj/shared/protocol/errors';
import { ERROR_TEXT } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { fmtCoins } from '../contract/contractLogic';

/**
 * 停靠界面的服务竖栏（《操作与界面设计》3.9；M2 任务 13）与收费维修流程（“已拍板的问题”1，S18）。
 * 放在钱包目录：维修是 M2 新增的收费服务，界面 `ui/station/StationView.tsx` 只负责显示和弹框。
 */

export const SERVICE_NAME: Record<string, string> = {
  fitting: '装配',
  repair: '维修',
  market: '市场',
  industry: '工业',
  clone: '克隆',
  insurance: '保险',
};

const ENABLED_SERVICES = new Set(['fitting', 'repair', 'market', 'industry', 'clone', 'insurance']);

export interface ServiceButton {
  key: string;
  label: string;
  enabled: boolean;
  /** 悬停提示（灰色时为原因） */
  title: string;
}

/** 空间站类型的服务列表 → 竖栏按钮。 */
export function stationServiceButtons(services: string[]): ServiceButton[] {
  return services.map((k) => {
    const enabled = ENABLED_SERVICES.has(k);
    return { key: k, label: SERVICE_NAME[k] ?? k, enabled, title: enabled ? '' : '后续版本' };
  });
}

/** 点服务按钮要做的事：开窗口（带意图）或走维修流程。 */
export type ServiceAction =
  | { kind: 'window'; window: 'fitting' }
  | { kind: 'window'; window: 'market' }
  | { kind: 'window'; window: 'industry'; intent: { tab: 'manufacture' } }
  | { kind: 'panel'; panel: 'clone' | 'insurance' }
  | { kind: 'repair' }
  | { kind: 'none' };

/**
 * 市场 = 打开市场窗口（市场窗口默认显示当前星域，停靠时即本站所在区域）；工业 = 打开工业窗口（生产页签）；
 * 装配 = 打开装配窗口；维修 = 先报价再确认收费。
 */
export function serviceAction(key: string): ServiceAction {
  if (!ENABLED_SERVICES.has(key)) return { kind: 'none' };
  if (key === 'clone' || key === 'insurance') return { kind: 'panel', panel: key };
  if (key === 'repair') return { kind: 'repair' };
  if (key === 'industry') return { kind: 'window', window: 'industry', intent: { tab: 'manufacture' } };
  return { kind: 'window', window: key as 'fitting' | 'market' };
}

/** 发请求（真实环境 = conn.request，测试注入假的）。 */
export type ServiceSend = (type: MsgType, payload?: unknown) => Promise<{ ok: boolean; code?: ErrorCode; params?: Record<string, unknown>; payload?: unknown }>;

/** 维修失败的中文原因。 */
export function repairErrorText(code: ErrorCode | undefined, params: Record<string, unknown> = {}): string {
  if (code === 'NOT_ENOUGH_MONEY') return params.need != null ? `余额不足：维修费 ${fmtCoins(Number(params.need))} 币` : '余额不足';
  if (code === 'NOT_DOCKED') return '舰船要停靠在空间站才能维修';
  if (code === 'INVALID_INPUT' && params.reason === 'noRepairService') return '这个空间站没有维修服务';
  if (code === 'NO_PERMISSION') return '只能维修自己的舰船';
  return code ? (ERROR_TEXT[code] ?? code) : '维修失败';
}

export type RepairOutcome =
  | { kind: 'noNeed' }
  | { kind: 'declined'; cost: number }
  | { kind: 'repaired'; cost: number }
  | { kind: 'error'; text: string };

/**
 * 根据报价确认舰船和模块维修，实际扣费以服务器返回的 cost 为准。
 */
export async function runRepair(send: ServiceSend, shipId: number, confirm: (text: string, cost: number) => Promise<boolean>): Promise<RepairOutcome> {
  const q = await send(MsgType.RepairQuote, { shipId });
  if (!q.ok) return { kind: 'error', text: repairErrorText(q.code, q.params) };
  const { cost, damagedModules = 0 } = q.payload as RepairQuoteView;
  // 装甲、结构和模块均完好时无需维修；护盾免费自然回充。
  if (cost <= 0 && !damagedModules) return { kind: 'noNeed' };
  const quote = cost > 0 ? `维修费 ${fmtCoins(cost)} 币` : `免费修复 ${damagedModules} 个模块`;
  if (!(await confirm(quote, cost))) return { kind: 'declined', cost };
  const r = await send(MsgType.RepairShip, { shipId });
  if (!r.ok) return { kind: 'error', text: repairErrorText(r.code, r.params) };
  return { kind: 'repaired', cost: (r.payload as { cost?: number } | undefined)?.cost ?? cost };
}

/** 维修结果的提示文字（null = 不提示）。 */
export function repairOutcomeText(o: RepairOutcome): string | null {
  if (o.kind === 'noNeed') return '无需维修';
  if (o.kind === 'repaired') return `维修完成，花费 ${fmtCoins(o.cost)} 币`;
  if (o.kind === 'error') return o.text;
  return null;
}
