import { useEffect, useState } from 'react';
import type { InventoryView } from '@xj/shared/asset/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import type { ProcurementContractView, ProcurementQueryResult } from '@xj/shared/npcEconomy/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { TaskBoardDeliverResult, TaskBoardEntryView } from '@xj/shared/war/types';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { countdown } from './NationTab';
import { deliverEntries, procurementCapacity, procurementPay } from './nationExtras';

const pack = loadConfigPack();
const map = loadStarMap();
const fmt = (n: number) => Math.round(n).toLocaleString('zh-CN');
const ownerName = (k: string) => (k === 'wanxiang' ? '万象商会' : (FACTION_NAME[k as FactionKey] ?? k));
const stationName = (id: number) => map.stations[id]?.name ?? `空间站 #${id}`;

/** 停靠站机库（物品变化时刷新） */
function useHangar(stationId: number | null): InventoryView['items'] {
  const inv = useUi((s) => s.dataVersion.inventory);
  const [items, setItems] = useState<InventoryView['items']>([]);
  useEffect(() => {
    if (stationId == null) return setItems([]);
    void act.conn.request(MsgType.InventoryQuery, { location: { kind: 'hangar', stationId } }).then((r) => setItems(r.ok ? (r.payload as InventoryView).items : []));
  }, [stationId, inv]);
  return items;
}

const resultText = (r: TaskBoardDeliverResult) =>
  r.kind === 'procurement'
    ? `交付 ${r.shares} 份（${fmt(r.quantity)} 件），得到 ${fmt(r.coins ?? 0)} 币${r.contribution ? `、贡献 ${fmt(r.contribution)}` : ''}`
    : `交进势力仓库 ${fmt(r.quantity)} 件${r.completed ? '，任务完成，奖励按份额发放' : ''}`;

/**
 * 势力窗口“采购与交付”页签（2026-12-09 补；《经济与产业设计》8.4、PvE 5.8，M6 工程决定 30）：
 * - NPC 采购合同（ProcurementQuery 533）：军需大类短缺时 NPC 势力在前线空间站按常态价 × 1.15 收购，按份交付；
 * - 玩家势力的“物资交付”条目（TaskBoardQuery 530）：把物品交进势力仓库推进共享进度。
 * 交付都走 TaskBoardDeliver 534，须停靠在对应空间站，物品从本人机库扣。
 */
export function ProcureTab() {
  const ver = useUi((s) => s.m6Version.war);
  const docked = useUi((s) => s.location?.stationId ?? null);
  const hangar = useHangar(docked);
  const [contracts, setContracts] = useState<ProcurementContractView[]>([]);
  const [entries, setEntries] = useState<TaskBoardEntryView[]>([]);
  const [shares, setShares] = useState<Record<number, string>>({});
  const [qty, setQty] = useState<Record<number, string>>({});
  const load = () => {
    void act.conn.request(MsgType.ProcurementQuery, {}).then((r) => r.ok && setContracts((r.payload as ProcurementQueryResult).contracts));
    void act.conn.request(MsgType.TaskBoardQuery, { kind: 'nationTask' }).then((r) => r.ok && setEntries((r.payload as { entries: TaskBoardEntryView[] }).entries));
  };
  useEffect(load, [ver]);
  const deliver = async (p: object) => {
    const r = await act.req(MsgType.TaskBoardDeliver, p);
    if (r.ok) {
      useUi.getState().toast(resultText(r.payload as TaskBoardDeliverResult), 'info');
      load();
    }
  };
  const now = Date.now();
  // 停靠站的合同排前面
  const sorted = [...contracts].sort((a, b) => Number(b.stationId === docked) - Number(a.stationId === docked) || a.id - b.id);
  const tasks = deliverEntries(entries);
  return (
    <div className="fc-pad">
      <h4>NPC 采购合同（常态价 × 1.15，按份收购；效忠该势力时每份另发同阶势力任务贡献）</h4>
      {!sorted.length && <div className="dim">目前没有 NPC 采购合同（军需大类短缺率超过 0.4 时发布）</div>}
      <table className="fc-table">
        <tbody>
          {sorted.map((c) => {
            const here = docked === c.stationId;
            const cap = here ? procurementCapacity(pack, c, hangar) : null;
            const n = Math.floor(Number(shares[c.id] ?? 1));
            return (
              <tr key={c.id}>
                <td>
                  {ownerName(c.owner)} · {pack.npcEconomy.categories[c.category]?.name ?? c.category}
                  <div className="dim">{c.typeKeys.map((k) => pack.names[k] ?? k).join('、')}</div>
                </td>
                <td>{stationName(c.stationId)}</td>
                <td className="mono">
                  每份 {fmt(c.shareQty)} × {fmt(c.unitPrice)} 币 = {fmt(procurementPay(c, 1))} 币
                  <div className="dim">
                    剩 {c.sharesLeft} / {c.sharesTotal} 份 · {c.tier} 阶 · {countdown(c.expiresAt, now)}后到期
                  </div>
                </td>
                <td>
                  {here ? (
                    <>
                      <input className="num" value={shares[c.id] ?? '1'} onChange={(e) => setShares({ ...shares, [c.id]: e.target.value })} /> 份
                      <button disabled={!cap || n < 1 || n > cap.shares} onClick={() => void deliver({ contractId: c.id, shares: n })}>
                        交付
                      </button>
                      <span className="dim">机库够交 {cap?.shares ?? 0} 份</span>
                    </>
                  ) : (
                    <span className="dim">停靠在该站才能交付</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <h4>本势力的物资交付任务（交进势力仓库，完成后按份额发贡献和金库奖励）</h4>
      {!tasks.length && <div className="dim">本势力任务板上没有物资交付任务（只有玩家势力成员才有）</div>}
      <table className="fc-table">
        <tbody>
          {tasks.map(({ entry, typeKey, left }) => {
            const have = hangar.filter((it) => it.typeKey === typeKey && !it.bound).reduce((a, it) => a + it.quantity, 0);
            const n = Math.floor(Number(qty[entry.id] ?? Math.min(left, have)));
            return (
              <tr key={entry.id}>
                <td>{entry.title}</td>
                <td className="mono">
                  还差约 {fmt(left)} 件 · 进度 {Math.round(entry.progress * 100)}%
                </td>
                <td className="mono">
                  奖励 贡献 {fmt(entry.reward.contribution)}
                  {entry.reward.coins > 0 && ` · ${fmt(entry.reward.coins)} 币`}
                </td>
                <td>
                  <input className="num" value={qty[entry.id] ?? String(Math.min(left, have))} onChange={(e) => setQty({ ...qty, [entry.id]: e.target.value })} /> 件
                  <button disabled={docked == null || n < 1 || n > have} onClick={() => void deliver({ entryId: entry.id, quantity: n })}>
                    交付
                  </button>
                  <span className="dim">停靠站机库有 {fmt(have)} 件（须停靠在势力核心空间站）</span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
