import type { LedgerEntryView, LedgerGroup, WalletQueryPayload, WalletView } from '@xj/shared/econ/types';
import { LEDGER_CODE_LABEL, ledgerGroup } from '@xj/shared/formulas/economy';
import { fmtCoins, fmtTime } from '../contract/contractLogic';

/**
 * 钱包窗口的纯逻辑（M2 任务 13，工程决定 23）：余额、托管中金额、流水表（时间、金额、余额、代码中文名、关联），
 * 按 收入 / 支出 / 转移 筛选，滚动到底加载下一页（每页 50 条，服务器 WalletQuery = 350）。
 */

export const WALLET_GROUPS: { key: LedgerGroup | null; label: string }[] = [
  { key: null, label: '全部' },
  { key: 'income', label: '收入' },
  { key: 'expense', label: '支出' },
  { key: 'transfer', label: '转移' },
];

/** 流水关联对象的中文名（ref_type）。 */
const REF_NAME: Record<string, string> = {
  order: '订单',
  trade: '成交',
  tradeTariff: '贸易关税',
  allianceCreate: '创建联盟',
  allianceTreasury: '联盟金库',
  allianceTax: '联盟税',
  allianceDissolve: '联盟解散结算',
  contract: '合同',
  bid: '拍卖出价 · 合同',
  bounty: '悬赏 · 对象',
  job: '生产作业',
  refine: '精炼',
  ship: '舰船',
  npc: 'NPC',
  character: '角色',
  asteroid: '小行星',
};

/** 关联列：“合同 #12”；没有关联为 “—”。 */
export function refText(refType: string | null, refId: number | null): string {
  if (!refType) return '—';
  const name = REF_NAME[refType] ?? refType;
  return refId != null ? `${name} #${refId}` : name;
}

export interface LedgerRow {
  id: number;
  time: string;
  /** 带符号的金额：+1,000 / -500 */
  amount: string;
  /** 收入绿、支出红（按金额正负） */
  tone: 'in' | 'out' | 'zero';
  balance: string;
  /** 代码中文名 + 代码，例：“修理费（S18）” */
  label: string;
  group: LedgerGroup;
  ref: string;
}

/** 一条流水 → 表格行。代码中文名以 shared 的 LEDGER_CODE_LABEL 为准（服务器没给 label 时也能显示）。 */
export function ledgerRow(e: LedgerEntryView): LedgerRow {
  const name = LEDGER_CODE_LABEL[e.code] ?? e.label ?? e.code;
  return {
    id: e.id,
    time: fmtTime(e.at),
    amount: e.amount > 0 ? `+${fmtCoins(e.amount)}` : fmtCoins(e.amount),
    tone: e.amount > 0 ? 'in' : e.amount < 0 ? 'out' : 'zero',
    balance: fmtCoins(e.balanceAfter),
    label: `${name}（${e.code}）`,
    group: ledgerGroup(e.code),
    ref: refText(e.refType, e.refId),
  };
}

/** 窗口里的钱包数据（第一页带余额和托管，翻页时追加流水）。 */
export interface WalletState {
  group: LedgerGroup | null;
  balance: number;
  escrow: WalletView['escrow'];
  entries: LedgerEntryView[];
  /** 下一页的 before；null = 没有更多 */
  nextBefore: number | null;
}

/** 请求负载：只带有值的字段。 */
export function walletQuery(group: LedgerGroup | null, before: number | null): WalletQueryPayload {
  return { ...(group ? { group } : {}), ...(before != null ? { before } : {}) };
}

/**
 * 合并一页：append = false 时整体替换（第一页、换筛选、数据变化后刷新）；true 时把新的一页接在后面（按编号去重）。
 * 余额和托管总取最新一页的值。
 */
export function mergeWalletPage(prev: WalletState | null, page: WalletView, group: LedgerGroup | null, append: boolean): WalletState {
  const base = append && prev && prev.group === group ? prev.entries : [];
  const seen = new Set(base.map((e) => e.id));
  const entries = [...base, ...page.entries.filter((e) => !seen.has(e.id))];
  return { group, balance: page.balance, escrow: page.escrow, entries, nextBefore: page.nextBefore };
}

/** 托管中的合计（买单 + 合同 + 出价）。 */
export const escrowTotal = (e: WalletView['escrow']): number => e.orders + e.contracts + e.bids;

/** 滚动到底（距底部 < 40 px）且还有下一页、不在加载中时加载下一页。 */
export function shouldLoadMore(m: { scrollTop: number; clientHeight: number; scrollHeight: number }, s: WalletState | null, loading: boolean): boolean {
  if (!s || loading || s.nextBefore == null) return false;
  return m.scrollTop + m.clientHeight >= m.scrollHeight - 40;
}

/** 发请求的函数（真实环境 = conn.request，测试注入假的）。 */
export type WalletSend = (payload: WalletQueryPayload) => Promise<{ ok: boolean; payload?: unknown }>;

/** 拉一页并合并：more = true 时从 state.nextBefore 往后加载。失败时返回 null（窗口显示原因）。 */
export async function loadWalletPage(send: WalletSend, state: WalletState | null, group: LedgerGroup | null, more: boolean): Promise<WalletState | null> {
  const before = more ? (state?.nextBefore ?? null) : null;
  if (more && before == null) return state;
  const r = await send(walletQuery(group, before));
  if (!r.ok) return null;
  return mergeWalletPage(state, r.payload as WalletView, group, more);
}
