import { useEffect, useState, type ReactNode } from 'react';
import type { ContractView } from '@xj/shared/econ/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { useUi } from '../../state/store';
import { ConfirmDialog } from '../inventory/widgets';
import { econ, nameOf, queryContracts, run, starMap } from './contractApi';
import {
  contractActions,
  fmtCoins,
  fmtLeft,
  fmtTime,
  minNextBid,
  parseCoins,
  stationLabel,
  STATUS_NAME,
  TYPE_NAME,
  type ContractActionKey,
} from './contractLogic';

/** 确认框的文字（接受前说明要付出什么）。 */
function confirmText(c: ContractView, key: ContractActionKey): { title: string; text: string; ok: string; danger?: boolean } {
  if (c.employment && key === 'accept') return { title: '接受雇佣', text: `雇期 ${c.employment.durationDays} 天。合同生效后雇主的交战对象可以攻击你，报酬 ${fmtCoins(c.reward ?? 0)} 币在到期后付给受雇方。`, ok: '接受雇佣' };
  if (c.employment && key === 'cancel' && c.status === 'accepted') return { title: '解除雇佣', text: '已履约的时间按比例付给受雇方，余款退回。', ok: '解除雇佣', danger: true };
  if (key === 'accept' && c.type === 'exchange') {
    const pay = [c.wantCoins > 0 ? `${fmtCoins(c.wantCoins)} 币` : '', ...c.wantItems.map((w) => `${nameOf(w.typeKey)} ×${fmtCoins(w.quantity)}`)].filter(Boolean);
    return {
      title: '接受交换合同',
      text: `你将付出：${pay.join('、') || '无'}（要求的物品须在 ${starMap.stations[c.stationId]?.name ?? ''} 的个人机库）。得到的物品留在该空间站。`,
      ok: '接受',
    };
  }
  if (key === 'accept') {
    return {
      title: '接运输委托',
      text: `接单时从你的钱包扣押金 ${fmtCoins(c.collateral ?? 0)} 币；密封货箱（${c.volume ?? 0} m³）会放进起点站你的机库。按时送到终点站机库后点“完成交付”，拿回押金和报酬 ${fmtCoins(c.reward ?? 0)} 币。`,
      ok: '接单',
    };
  }
  if (key === 'cancel') return { title: '取消合同', text: '物品和托管的游戏币退回给你，发布费不退。', ok: '取消合同', danger: true };
  if (key === 'fail') return { title: '宣告失败', text: '承运方已超期。宣告失败后报酬和押金归你，货箱就地拆开、货物归承运方。', ok: '宣告失败', danger: true };
  return { title: '完成交付', text: '货箱须在终点站你的个人机库里。完成后货物交给委托方，报酬和押金付给你。', ok: '完成' };
}

const OK_TEXT: Record<ContractActionKey, string> = {
  accept: '已接受合同',
  bid: '出价成功',
  complete: '运输委托已完成',
  fail: '已宣告失败',
  cancel: '合同已取消',
};
const MSG: Record<ContractActionKey, MsgType> = {
  accept: MsgType.ContractAccept,
  bid: MsgType.ContractBid,
  complete: MsgType.ContractComplete,
  fail: MsgType.ContractFail,
  cancel: MsgType.ContractCancel,
};

/**
 * 合同详情：按类型列出条件，给出 接受 / 出价（显示最低出价）/ 完成 / 宣告失败 / 取消。
 * 操作成功后用服务器返回的最新合同刷新；收到 DataChanged 的 contracts 时重新查一次。
 */
export function ContractDetail(props: { contract: ContractView; onBack: () => void; onChanged: (c: ContractView) => void }) {
  const c = props.contract;
  const myName = useUi((s) => s.characterName);
  const ver = useUi((s) => s.dataVersion.contracts);
  const [bid, setBid] = useState('');
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState<ContractActionKey | null>(null);
  const now = Date.now();
  const actions = contractActions(c, { name: myName, now });
  const min = c.type === 'auction' ? minNextBid(c, econ) : 0;

  // 数据变化（被超价、被接受、到期结算）时刷新这张合同
  const [seen] = useState(ver);
  useEffect(() => {
    if (ver === seen) return;
    void (async () => {
      for (const scope of ['mine', 'available'] as const) {
        const r = await queryContracts(scope, c.type);
        const hit = typeof r === 'string' ? undefined : r.find((x) => x.id === c.id);
        if (hit) return props.onChanged(hit);
      }
    })();
  }, [ver]);

  const exec = async (key: ContractActionKey) => {
    let payload: Record<string, unknown> = { contractId: c.id };
    if (key === 'bid') {
      const amount = parseCoins(bid);
      if (amount == null || amount < 1) return useUi.getState().toast('出价要填正整数');
      payload = { contractId: c.id, amount };
    }
    setBusy(true);
    const r = await run(MSG[key], payload, OK_TEXT[key]);
    setBusy(false);
    if (r.ok) {
      setBid('');
      props.onChanged(r.payload as ContractView);
    }
  };

  const rows: [string, ReactNode][] = [
    ['类型', `${TYPE_NAME[c.type]}${c.mine ? '（我发起的）' : ''}`],
    ['状态', STATUS_NAME[c.status]],
    ['发起方', c.issuerName],
  ];
  if (c.acceptorName) rows.push([c.type === 'auction' ? '得标方' : c.type === 'courier' ? '承运方' : '接受方', c.acceptorName]);
  if (c.description) rows.push(['合同说明', <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{c.description}</span>]);
  rows.push([c.type === 'courier' ? '起点' : '空间站', stationLabel(starMap, c.stationId)]);
  if (c.type === 'courier') rows.push(['终点', stationLabel(starMap, c.endStationId)]);
  if (c.status === 'open') rows.push(['有效期至', `${fmtTime(c.expiresAt)}（剩余 ${fmtLeft(c.expiresAt - now)}）`]);
  if (c.type === 'exchange') {
    rows.push(['给出游戏币', `${fmtCoins(c.giveCoins)} 币`]);
    rows.push(['要求游戏币', `${fmtCoins(c.wantCoins)} 币`]);
    rows.push(['要求物品', c.wantItems.length ? c.wantItems.map((w,i) => <span key={w.typeKey} data-acquire={w.typeKey}>{i?'、':''}{nameOf(w.typeKey)} ×{fmtCoins(w.quantity)}</span>) : '无']);
  }
  if (c.type === 'auction') {
    rows.push(['起拍价', `${fmtCoins(c.startPrice ?? 0)} 币`]);
    rows.push(['一口价', c.buyout != null ? `${fmtCoins(c.buyout)} 币` : '无']);
    rows.push(['当前价', c.topBid != null ? `${fmtCoins(c.topBid)} 币（${c.bids ?? 0} 次出价）` : '还没有出价']);
  }
  if (c.type === 'courier') {
    rows.push(['报酬', `${fmtCoins(c.reward ?? 0)} 币`]);
    rows.push(['押金', `${fmtCoins(c.collateral ?? 0)} 币`]);
    rows.push(['货物体积', `${c.volume ?? 0} m³（密封货箱）`]);
    if (c.dueAt != null) rows.push(['完成期限', `${fmtTime(c.dueAt)}（${c.dueAt > now ? `剩余 ${fmtLeft(c.dueAt - now)}` : '已超期'}）`]);
  }
  if (c.employment) {
    rows.push(['雇佣对象', c.employment.worker === 'corp' ? '军团' : '角色'], ['任务说明', c.employment.task],
      ['雇期', `${c.employment.durationDays} 天`], ['报酬', `${fmtCoins(c.reward ?? 0)} 币`]);
    if (c.dueAt != null) rows.push(['雇期截止', fmtTime(c.dueAt)]);
  }

  const dlg = ask ? confirmText(c, ask) : null;

  return (
    <div className="ctr-detail">
      <div className="ctr-bar">
        <button onClick={props.onBack}>← 返回列表</button>
        <span className="t">合同 #{c.id}</span>
      </div>
      <div className="ctr-detail-main">
        <div className="ctr-kv">
          {rows.map(([k, v]) => (
            <div key={k} className="row">
              <span className="k">{k}</span>
              <span className="v">{v}</span>
            </div>
          ))}
        </div>
        <div className="ctr-items">
          <div className="k">{c.type === 'exchange' ? '合同给出的物品' : c.type === 'auction' ? '拍卖物品' : '运输货物'}</div>
          <table className="grid">
            <tbody>
              {c.items.map((i) => (
                <tr key={i.typeKey} data-acquire={i.typeKey}>
                  <td>{nameOf(i.typeKey)}</td>
                  <td className="mono" style={{ textAlign: 'right' }}>
                    ×{fmtCoins(i.quantity)}
                  </td>
                </tr>
              ))}
              {!c.items.length && (
                <tr>
                  <td className="dim">无</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      <div className="ctr-actions">
        {actions.map((a) =>
          a.key === 'bid' ? (
            <span key="bid" className="bid">
              <input placeholder={`最低 ${fmtCoins(min)}`} value={bid} onChange={(e) => setBid(e.target.value)} disabled={!!a.disabled || busy} />
              <button onClick={() => setBid(String(min))} disabled={!!a.disabled || busy}>
                最低价
              </button>
              <button className="active" title={a.disabled ?? ''} disabled={!!a.disabled || busy} onClick={() => void exec('bid')}>
                出价
              </button>
              <span className="hint">
                最低出价 {fmtCoins(min)} 币{c.buyout != null ? `；出价 ≥ 一口价 ${fmtCoins(c.buyout)} 立即成交` : ''}；出价从钱包转入托管，被超过时退回
              </span>
            </span>
          ) : (
            <button
              key={a.key}
              className={a.key === 'cancel' || a.key === 'fail' ? 'danger' : 'active'}
              title={a.disabled ?? ''}
              disabled={!!a.disabled || busy}
              onClick={() => setAsk(a.key)}
            >
              {a.label}
            </button>
          ),
        )}
        {actions.some((a) => a.disabled) && <span className="hint">{actions.find((a) => a.disabled)?.disabled}</span>}
        {!actions.length && <span className="hint">没有可执行的操作</span>}
      </div>
      {dlg && ask && <ConfirmDialog title={dlg.title} text={dlg.text} okText={dlg.ok} danger={dlg.danger} onOk={() => void exec(ask)} onCancel={() => setAsk(null)} />}
    </div>
  );
}
