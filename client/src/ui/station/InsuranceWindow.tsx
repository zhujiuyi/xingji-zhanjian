import { useEffect, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { InsuranceBuyRequest, InsurancePolicyView, InsuranceQuote, InsuranceTier, InsuranceView } from '@xj/shared/insurance/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { conn } from '../../game/actions';
import { useUi } from '../../state/store';
import { fmtCoins } from '../contract/contractLogic';
import { ConfirmDialog } from '../inventory/widgets';
import { Window } from '../Window';
import { localTime, medicalError } from './medicalServices';
import './medicalServices.css';

const names = loadConfigPack().names;
const TIER_LABEL: Record<InsuranceTier, string> = { standard: '标准', advanced: '高级' };

export function InsuranceWindow({ stationId, initialShipId, onClose }: { stationId: number; initialShipId?: number | null; onClose: () => void }) {
  const shipsVersion = useUi((s) => s.dataVersion.ships);
  const wallet = useUi((s) => s.wallet);
  const [view, setView] = useState<InsuranceView | null>(null);
  const [selected, setSelected] = useState<number | null>(initialShipId ?? null);
  const [ask, setAsk] = useState<{ shipId: number; name: string; quote: InsuranceQuote } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let active = true;
    void conn.request(MsgType.InsuranceQuery).then((reply) => {
      if (!active) return;
      if (reply.ok) setView(reply.payload as InsuranceView);
      else setMessage(medicalError(reply));
    });
    return () => { active = false; };
  }, [stationId, shipsVersion]);

  const ship = view?.ships.find((entry) => entry.shipId === selected) ?? view?.ships[0];
  const buy = async (shipId: number, tier: InsuranceTier) => {
    setBusy(true);
    const reply = await conn.request(MsgType.InsuranceBuy, { shipId, tier } satisfies InsuranceBuyRequest);
    setBusy(false);
    setMessage(reply.ok ? '保单已生效' : medicalError(reply));
    if (reply.ok) {
      const policy = reply.payload as InsurancePolicyView;
      setView((old) => old && { ...old, ships: old.ships.map((entry) => entry.shipId === shipId ? { ...entry, policy } : entry) });
    }
  };
  return (
    <Window id="insurance-m7" title="舰船保险" def={{ x: 370, y: 115, w: 490, h: 330 }} extra={<button onClick={onClose}>×</button>}>
      <div className="medical-service">
        {!view && !message && <p role="status">正在查询舰船…</p>}
        {view && !ship && <p>本站没有可投保的舰船。</p>}
        {ship && view && <>
          <div className="medical-row" data-acquire={ship.typeKey}>
            <label>舰船 <select value={ship.shipId} onChange={(event) => setSelected(Number(event.target.value))}>
              {view.ships.map((entry) => <option key={entry.shipId} value={entry.shipId}>
                {entry.name ?? names[entry.typeKey] ?? entry.typeKey} #{entry.shipId}
              </option>)}
            </select></label>
            <span>基准价 {fmtCoins(ship.basePrice)} 币</span>
          </div>
          {ship.policy ? (
            <p>{TIER_LABEL[ship.policy.tier]}保单 · 赔付 {fmtCoins(ship.policy.payout)} 币 · 到期 {localTime(ship.policy.expiresAt)}</p>
          ) : (
            <table className="grid">
              <thead><tr><th>档位</th><th>保费</th><th>赔付</th><th>期限 {view.termS / 86_400} 天</th></tr></thead>
              <tbody>{ship.quotes.map((quote) => <tr key={quote.tier}>
                <td>{TIER_LABEL[quote.tier]}</td>
                <td>{fmtCoins(quote.premium)} 币</td>
                <td>{fmtCoins(quote.payout)} 币</td>
                <td><button disabled={busy || quote.premium > wallet} title={quote.premium > wallet ? '余额不足' : ''}
                  onClick={() => setAsk({ shipId: ship.shipId, name: ship.name ?? names[ship.typeKey] ?? ship.typeKey, quote })}>投保</button></td>
              </tr>)}</tbody>
            </table>
          )}
          <p className="medical-muted">保障范围为舰体。自毁、执法击毁均免赔，舰船转手或打包时保单作废。</p>
        </>}
        {ask && <ConfirmDialog title="舰船投保" text={`为 ${ask.name} 支付 ${fmtCoins(ask.quote.premium)} 币购买${TIER_LABEL[ask.quote.tier]}保单？`}
          okText="确认投保" onCancel={() => setAsk(null)} onOk={() => void buy(ask.shipId, ask.quote.tier)} />}
        {message && <p role="status">{message}</p>}
      </div>
    </Window>
  );
}
