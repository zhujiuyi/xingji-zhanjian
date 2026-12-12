import {statLine} from '@xj/shared/tech/display';
import { useEffect, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { showSources } from '../acquisition/state';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { fmtCoins, fmtPrice, regionOfSystem } from '../market/marketState';
import { Modal } from '../inventory/widgets';
import { buildBuyPlan, loadBooks, runBuyPlan, type BuyPlan } from './marketBuy';

const pack = loadConfigPack();
const map = loadStarMap();
const nameOf = (k: string) => pack.names[k] ?? k;
const stName = (id: number) => map.stations[id]?.name ?? `空间站 #${id}`;

/** 市场购买确认框：读当前星域订单簿 → 列出每项最低价成交量、合计和交货地点 → 确认后立即买入。 */
export function MarketBuyDialog(p: { title: string; needs: { typeKey: string; count: number }[]; onClose: () => void }) {
  const systemId = useUi((s) => s.location?.systemId ?? null);
  const regionId = regionOfSystem(map, systemId);
  const [plan, setPlan] = useState<BuyPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const needKey = p.needs.map((n) => `${n.typeKey}:${n.count}`).join(',');
  useEffect(() => {
    if (regionId == null) return;
    setPlan(null);
    void loadBooks(regionId, p.needs.map((n) => n.typeKey), (t, x) => act.conn.request(t, x)).then((books) => setPlan(buildBuyPlan(p.needs, books, map, pack.economy)));
  }, [regionId, needKey]);
  const balance = useUi((s) => s.wallet);
  const [budget,setBudget]=useState('');
  const cap=budget?Number(budget):balance;
  const canBuy = !!plan && plan.total<=Math.min(cap,balance) && plan.lines.some((l) => l.qty > 0) && !busy;
  return (
    <Modal onCancel={p.onClose}>
      <div className="dlg-title">{p.title}</div>
      {regionId == null ? (
        <div>不在星域内，无法查询市场。</div>
      ) : !plan ? (
        <div>正在读取当前星域（{map.regions[regionId]?.name ?? regionId}）的卖单…</div>
      ) : (
        <div style={{ minWidth: 360 }}>
          <div style={{ color: 'var(--text2)', marginBottom: 6 }}>按 {map.regions[regionId]?.name ?? ''} 星域最便宜的卖单立即买入；物品留在卖方空间站的机库。</div>
          <table style={{ width: '100%', fontSize: 12 }}>
            <tbody>
              {plan.lines.map((l) => (
                <tr key={l.typeKey} data-acquire={l.typeKey}>
                  <td>{nameOf(l.typeKey)} {l.selected?.map((k,i)=><div className="tech-readout" key={i}>交付 · {nameOf(k)} · {statLine(pack,k)}</div>)} {l.qty<l.want && <button className="acq-shortcut" onClick={()=>showSources(l.typeKey)}>获取</button>}</td>
                  <td className="mono" style={{ color: l.qty < l.want ? 'var(--warn, #F5A524)' : undefined }}>
                    {l.qty} / {l.want}
                  </td>
                  <td className="mono">{l.qty ? `≤ ${fmtPrice(l.limitPrice)}` : '无卖单'}</td>
                  <td className="mono" style={{ textAlign: 'right' }}>
                    {fmtCoins(l.total)} 币
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div style={{ marginTop: 6 }}>
            合计 <b className="mono">{fmtCoins(plan.total)}</b> 币{<span style={{ color: 'var(--text2)' }}>（余额 {fmtCoins(balance)}）</span>}
          </div>
          <label>最高预算 <input type="number" min={0} placeholder={String(balance)} value={budget} onChange={e=>setBudget(e.target.value)}/> 币</label>
          {plan.short && <div style={{ color: 'var(--text2)' }}>部分物品卖单不足，只买能买到的数量。</div>}
          <div style={{ color: 'var(--text2)', fontSize: 12 }}>
            交货：
            {[...new Set(plan.lines.flatMap((l) => l.where.map((w) => w.stationId)))].map(stName).join('、') || '—'}
          </div>
        </div>
      )}
      <div className="btns">
        <button onClick={p.onClose}>取消</button>
        <button
          className="active"
          disabled={!canBuy}
          onClick={async () => {
            setBusy(true);
            const got = await runBuyPlan(plan!, act.req);
            setBusy(false);
            if (got > 0) useUi.getState().toast(`已买入 ${got} 件`, 'info');
            p.onClose();
          }}
        >
          确认购买
        </button>
      </div>
    </Modal>
  );
}
