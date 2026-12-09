import { useEffect, useState } from 'react';
import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { ConscriptionOrderView } from '@xj/shared/war/types';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { systemName } from '../battle/battleLogic';
import { countdown } from '../faction/NationTab';

const REASON = { borderCampaign: '边境战役', punitive: '讨伐玩家势力', recover: '收复失地', nationLevy: '势力征召' } as const;
const STATUS = { issued: '待响应', mustering: '已表示出兵', attended: '已响应', exempted: '已缴免役金', noShow: '未响应', refused: '已拒绝', cancelled: '已取消' } as const;
const money = (n: number) => n.toLocaleString('zh-CN');

/**
 * 领地窗口“征召令”页签（M6 任务 22）：集结星系与时间、最低出兵规模、出兵 / 缴免役金 / 拒绝、历史记录。
 * 只有军团长能响应。消息 ConscriptionQuery 525、ConscriptionRespond 479，收到 WarUpdate 251 时刷新。
 */
export function ConscriptionTab() {
  const ver = useUi((s) => s.m6Version.war);
  const [orders, setOrders] = useState<ConscriptionOrderView[]>([]);
  const [history, setHistory] = useState(false);
  const load = () => void act.conn.request(MsgType.ConscriptionQuery, { history }).then((r) => r.ok && setOrders((r.payload as { orders: ConscriptionOrderView[] }).orders));
  useEffect(load, [ver, history]);
  const respond = async (orderId: number, action: 'attend' | 'exempt' | 'refuse') => {
    if ((await act.req(MsgType.ConscriptionRespond, { orderId, action })).ok) load();
  };
  const now = Date.now();
  return (
    <div className="tr-pad">
      <div className="row">
        <label>
          <input type="checkbox" checked={history} onChange={(e) => setHistory(e.target.checked)} /> 显示历史
        </label>
        <span className="dim">集结后 1 小时内到场、留满 2 小时算响应；不响应记一次欠缴贡赋、对该势力声望 −1。</span>
      </div>
      {!orders.length && <div className="tr-msg">没有征召令</div>}
      {orders.map((o) => (
        <div key={o.id} className="row">
          <b>{FACTION_NAME[o.issuer as FactionKey] ?? o.issuer}</b>
          <span>{REASON[o.reason]}</span>
          <span>
            集结 {systemName(o.musterSystemId)}，{o.musterAt > now ? countdown(o.musterAt, now) + '后' : new Date(o.musterAt).toLocaleString('zh-CN')}
          </span>
          <span className="mono">最低 {o.minStrength} 兵力点</span>
          <span className={o.status === 'noShow' ? 'warn' : ''}>{STATUS[o.status]}</span>
          {(o.status === 'issued' || o.status === 'mustering') && (
            <>
              {o.status === 'issued' && <button onClick={() => void respond(o.id, 'attend')}>出兵</button>}
              {o.exemptionFee != null ? (
                <button onClick={() => confirm('从军团主账户缴免役金 ' + money(o.exemptionFee!) + ' 币？') && void respond(o.id, 'exempt')}>缴免役金 {money(o.exemptionFee)}</button>
              ) : (
                <span className="dim">全面战争，不能缴免役金</span>
              )}
              <button onClick={() => void respond(o.id, 'refuse')}>拒绝</button>
            </>
          )}
        </div>
      ))}
    </div>
  );
}
