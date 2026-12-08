import { useEffect, useRef, useState } from 'react';
import type { LedgerGroup } from '@xj/shared/econ/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { toggleWindowKey, useUi } from '../../state/store';
import { fmtCoins } from '../contract/contractLogic';
import { Window } from '../Window';
import { escrowTotal, ledgerRow, loadWalletPage, shouldLoadMore, WALLET_GROUPS, type WalletSend, type WalletState } from './walletLogic';
import './wallet.css';

const send: WalletSend = (p) => act.conn.request(MsgType.WalletQuery, p);

/**
 * 钱包窗口（M2 工程决定 23）：640×480。顶部余额与托管中金额（买单 / 合同 / 出价），
 * 下方流水表（时间、金额（收入绿、支出红）、余额、代码中文名、关联），收入 / 支出 / 转移筛选，滚动到底加载下一页。
 * 入口：侧边主菜单顶部的游戏币数字。收到 DataChanged 的 wallet 时刷新第一页。
 */
export function WalletWindow() {
  const ver = useUi((s) => s.dataVersion.wallet);
  const [group, setGroup] = useState<LedgerGroup | null>(null);
  const [state, setState] = useState<WalletState | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 最近一次请求的序号：旧请求晚到的回答丢弃 */
  const seq = useRef(0);

  const load = (more: boolean, base: WalletState | null) => {
    const my = ++seq.current;
    setLoading(true);
    void loadWalletPage(send, base, group, more).then((s) => {
      if (my !== seq.current) return;
      setLoading(false);
      if (s) {
        setState(s);
        setError(null);
      } else setError('读取钱包失败，稍后再试');
    });
  };

  useEffect(() => load(false, null), [group, ver]);

  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (shouldLoadMore({ scrollTop: el.scrollTop, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight }, state, loading)) load(true, state);
  };

  const rows = (state?.entries ?? []).map(ledgerRow);
  const esc = state?.escrow ?? { orders: 0, contracts: 0, bids: 0 };

  return (
    <Window id="wallet-m2" title="钱包" def={{ x: 220, y: 100, w: 640, h: 480 }} extra={<button onClick={() => toggleWindowKey('wallet')}>×</button>}>
      <div className="wal">
        <div className="wal-top">
          <div>
            <div className="k">余额</div>
            <div className="big mono">{state ? fmtCoins(state.balance) : '…'} 币</div>
          </div>
          <div>
            <div className="k">托管中 {fmtCoins(escrowTotal(esc))} 币</div>
            <div className="esc mono">
              <span>买单 {fmtCoins(esc.orders)}</span>
              <span>合同 {fmtCoins(esc.contracts)}</span>
              <span>出价 {fmtCoins(esc.bids)}</span>
            </div>
          </div>
        </div>
        <div className="tabs">
          {WALLET_GROUPS.map((g) => (
            <button key={g.label} className={group === g.key ? 'active' : ''} onClick={() => setGroup(g.key)}>
              {g.label}
            </button>
          ))}
          <span style={{ flex: 1 }} />
          <button onClick={() => load(false, null)} disabled={loading}>
            刷新
          </button>
        </div>
        <div className="wal-list" onScroll={onScroll}>
          <table className="grid">
            <thead>
              <tr>
                <th style={{ width: 92 }}>时间</th>
                <th style={{ width: 110, textAlign: 'right' }}>金额</th>
                <th style={{ width: 110, textAlign: 'right' }}>余额</th>
                <th>类型</th>
                <th>关联</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="mono">{r.time}</td>
                  <td className={`mono amt ${r.tone}`}>{r.amount}</td>
                  <td className="mono" style={{ textAlign: 'right' }}>
                    {r.balance}
                  </td>
                  <td title={r.label}>{r.label}</td>
                  <td className="ref">{r.ref}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="wal-msg" onClick={() => !loading && state?.nextBefore != null && load(true, state)}>
            {error ?? (loading ? '加载中…' : !rows.length ? '没有流水' : state?.nextBefore == null ? '没有更多了' : '滚动到底或点这里加载更多')}
          </div>
        </div>
      </div>
    </Window>
  );
}
