import { useEffect, useState } from 'react';
import { MsgType } from '@xj/shared/protocol/messages';
import type { OrganizationPeaceAction, OrganizationPeaceOffer, OrganizationWarParty, WarQueryResult, WarView } from '@xj/shared/war/types';
import { conn, req } from '../../game/actions';
import { useUi } from '../../state/store';

export function WarPeacePanel({ party }: { party: OrganizationWarParty }) {
  const type = party.startsWith('corp:') ? MsgType.CorpWarAction : MsgType.AllianceWarAction;
  const version = useUi((s) => s.m6Version.war);
  const [wars, setWars] = useState<WarView[]>([]);
  const [offers, setOffers] = useState<OrganizationPeaceOffer[]>([]);
  const [amounts, setAmounts] = useState<Record<number, string>>({});
  const [acting, setActing] = useState(false);
  const load = () => {
    void conn.request(MsgType.WarQuery).then((r) => {
      if (r.ok) setWars((r.payload as WarQueryResult).wars.filter((w) => w.kind === 'corp' && w.status !== 'ended' && (w.a === party || w.b === party)));
    });
    void conn.request(type, { action: 'listPeace' }).then((r) => {
      if (r.ok) setOffers((r.payload as { offers: OrganizationPeaceOffer[] }).offers);
    });
  };
  useEffect(load, [version, party]);
  const send = async (action: OrganizationPeaceAction) => {
    if (acting) return;
    setActing(true);
    try { if ((await req(type, action)).ok) load(); }
    finally { setActing(false); }
  };
  return <section className="cp-box">
    <h4>停战提议</h4>
    {!wars.length && <div className="dim">没有组织战争</div>}
    {wars.map((war) => {
      const rival = war.a === party ? war.bName : war.aName;
      const offer = offers.find((row) => row.warId === war.id);
      const amount = Number(amounts[war.id] ?? 0);
      return <article key={war.id} style={{ marginBottom: 8 }}>
        <div>{rival} · {war.status === 'preparing' ? '准备期' : '交战中'}</div>
        {offer ? <div className="row">
          <span>{offer.surrender ? '投降' : '求和'} · {offer.amount.toLocaleString('zh-CN')} 币</span>
          {offer.receiver === party ? <>
            <button disabled={acting} onClick={() => {
              if (confirm(`确认接受${offer.surrender ? '投降' : '求和'}并结束这场战争？`)) void send({ action: 'respondPeace', treatyId: offer.id, accept: true });
            }}>接受</button>
            <button disabled={acting} onClick={() => void send({ action: 'respondPeace', treatyId: offer.id, accept: false })}>拒绝</button>
          </> : <span className="dim">等待对方答复</span>}
        </div> : war.attacker !== party && <div className="row">
          <label>约定赔款 <input type="number" min={0} step={1} value={amounts[war.id] ?? '0'} onChange={(e) => setAmounts((a) => ({ ...a, [war.id]: e.target.value }))} /></label>
          <button disabled={acting || !Number.isSafeInteger(amount) || amount < 0} onClick={() => void send({ action: 'offerPeace', warId: war.id, amount, surrender: false })}>提出求和</button>
          <button disabled={acting || !Number.isSafeInteger(amount) || amount < 0} onClick={() => void send({ action: 'offerPeace', warId: war.id, amount, surrender: true })}>提出投降</button>
        </div>}
      </article>;
    })}
  </section>;
}
