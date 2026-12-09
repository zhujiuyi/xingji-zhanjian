import { useEffect, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { FACTION_NAME, FACTIONS, type FactionKey } from '@xj/shared/config/types';
import { isNpcFactionKey, type PolityKey } from '@xj/shared/nation/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { DIPLOMACY_STATE_NAME, type DiplomacyQueryResult, type TreatyTerm, type TreatyView } from '@xj/shared/war/types';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { countdown } from './NationTab';
import { TradeAgreementPanel } from './TradeAgreementPanel';

const pack = loadConfigPack();
const fmt = (n: number) => Math.round(n).toLocaleString('zh-CN');
const TREATY_NAME = { peace: '和约', amnesty: '招安', alliance: '结盟', vassal: '附庸' } as const;

/** 宣战的准备金与准备期（对 NPC 势力 / 玩家势力之间） */
export function declareCost(target: string): { fee: number; prepareH: number; note: string } {
  const d = pack.war.declare;
  if (isNpcFactionKey(target)) return { fee: d.npc.fee, prepareH: d.npc.prepareS / 3600, note: `本势力要成立满 ${d.npc.minAgeDays} 天` };
  return { fee: d.nation.fee, prepareH: d.nation.prepareS / 3600, note: '' };
}

/** 条款的文字 */
export function termText(t: TreatyTerm, name: (k: string) => string): string {
  if (t.kind === 'cedePlanet') return `${name(t.from)} 把星球 #${t.planetId} 割让给 ${name(t.to)}`;
  if (t.kind === 'reparation') return `${name(t.payer)} 向 ${name(t.payee)} 赔款 ${fmt(t.amount)} 币`;
  if (t.kind === 'truce') return `停战 ${t.days} 天`;
  return `${name(t.vassal)} 称臣为 ${name(t.suzerain)} 的附庸（每周 ${fmt(t.weekly)} 币，赎金 ${fmt(t.ransom)} 币）`;
}

/**
 * 势力窗口“外交”页签（M6 任务 13）：关系列表、待处理的协议、宣战对话框（显示准备金和准备期）、结盟、附庸、军团宣战。
 * 宣战、和约、结盟、附庸由领袖决定（外交职务可以提出）。消息 DiplomacyQuery 510、DiplomacyAction 511、CorpWarAction 514，收到 WarUpdate 251 时刷新。
 */
export function DiplomacyTab() {
  const ver = useUi((s) => s.m6Version.war);
  const [d, setD] = useState<DiplomacyQueryResult | null>(null);
  const [target, setTarget] = useState<string>(FACTIONS[0]);
  const [vassal, setVassal] = useState({ weekly: '0', ransom: '0' });
  const [corpTarget, setCorpTarget] = useState('');
  const load = () => void act.conn.request(MsgType.DiplomacyQuery, {}).then((r) => r.ok && setD(r.payload as DiplomacyQueryResult));
  useEffect(load, [ver]);
  const call = async (type: MsgType, p: object) => {
    if ((await act.req(type, p)).ok) load();
  };
  if (!d) return <div className="fc-msg">读取中…</div>;
  const names = new Map(d.relations.map((r) => [r.other as string, r.otherName]));
  const name = (k: string) => (FACTION_NAME[k as FactionKey] ?? names.get(k) ?? k);
  const now = Date.now();
  const cost = declareCost(target);
  const nationSelf = d.self != null && d.self.startsWith('pf:');
  return (
    <div className="fc-pad">
      <h4>关系</h4>
      {!d.relations.length && <div className="dim">与所有势力保持中立</div>}
      <table className="fc-table">
        <tbody>
          {d.relations.map((r) => (
            <tr key={r.other}>
              <td>{r.otherName || name(r.other)}</td>
              <td className={r.state === 'war' ? 'warn' : r.state === 'alliance' ? 'ok' : ''}>{DIPLOMACY_STATE_NAME[r.state]}</td>
              <td className="dim">{r.until != null && r.until > now ? `${countdown(r.until, now)}后结束` : `自 ${new Date(r.since).toLocaleDateString('zh-CN')}`}</td>
              <td>
                {r.state === 'preparing' && r.warId != null && <button onClick={() => void call(MsgType.DiplomacyAction, { action: 'cancelWar', warId: r.warId })}>撤回宣战</button>}
                {r.state === 'alliance' && <button onClick={() => void call(MsgType.DiplomacyAction, { action: 'breakAlliance', target: r.other })}>解除结盟</button>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {d.treaties.length > 0 && (
        <>
          <h4>待处理的协议</h4>
          {d.treaties.map((t: TreatyView) => (
            <div key={t.id} className="row">
              <b>{TREATY_NAME[t.kind]}</b> {name(t.proposer)} → {name(t.receiver)}：{t.terms.map((x) => termText(x, name)).join('；') || '无附加条款'}
              {t.expiresAt != null && <span className="dim">（{countdown(t.expiresAt, now)}后过期）</span>}
              {t.receiver === d.self && (
                <>
                  <button onClick={() => void call(t.kind === 'amnesty' ? MsgType.AmnestyRespond : MsgType.DiplomacyAction, t.kind === 'amnesty' ? { treatyId: t.id, accept: true } : { action: 'respondTreaty', treatyId: t.id, accept: true })}>接受</button>
                  <button onClick={() => void call(t.kind === 'amnesty' ? MsgType.AmnestyRespond : MsgType.DiplomacyAction, t.kind === 'amnesty' ? { treatyId: t.id, accept: false } : { action: 'respondTreaty', treatyId: t.id, accept: false })}>拒绝</button>
                </>
              )}
            </div>
          ))}
        </>
      )}
      {nationSelf && (
        <>
          <h4>宣战 · 结盟 · 附庸</h4>
          <div className="row">
            目标
            <select value={FACTIONS.includes(target as FactionKey) ? target : ''} onChange={(e) => setTarget(e.target.value)}>
              {FACTIONS.map((f) => (
                <option key={f} value={f}>
                  {FACTION_NAME[f]}
                </option>
              ))}
              <option value="">玩家势力（填编号）</option>
            </select>
            {!FACTIONS.includes(target as FactionKey) && <input className="num" placeholder="pf:编号" value={target} onChange={(e) => setTarget(e.target.value)} />}
          </div>
          <div className="row">
            宣战准备金 <b className="mono">{fmt(cost.fee)}</b> 币 · 准备期 {cost.prepareH} 小时{cost.note && ` · ${cost.note}`}
            <button
              className="danger"
              onClick={() => {
                if (confirm(`对 ${name(target)} 宣战：从金库扣 ${fmt(cost.fee)} 币准备金，${cost.prepareH} 小时后进入交战。确定？`))
                  void call(MsgType.DiplomacyAction, { action: 'declareWar', target: target as PolityKey });
              }}
            >
              宣战
            </button>
            {!isNpcFactionKey(target) && <button onClick={() => void call(MsgType.DiplomacyAction, { action: 'proposeAlliance', target })}>提议结盟</button>}
          </div>
          {!isNpcFactionKey(target) && (
            <div className="row">
              提议本势力称臣为它的附庸：每周 <input className="num" value={vassal.weekly} onChange={(e) => setVassal({ ...vassal, weekly: e.target.value })} /> 币，赎金{' '}
              <input className="num" value={vassal.ransom} onChange={(e) => setVassal({ ...vassal, ransom: e.target.value })} /> 币
              <button onClick={() => void call(MsgType.DiplomacyAction, { action: 'proposeVassal', target, weekly: Number(vassal.weekly), ransom: Number(vassal.ransom) })}>提议</button>
              <button onClick={() => void call(MsgType.DiplomacyAction, { action: 'releaseVassal' })}>付赎金解除附庸</button>
            </div>
          )}
        </>
      )}
      {nationSelf && <TradeAgreementPanel version={ver} />}
      <h4>军团宣战</h4>
      <div className="dim">
        需要 diplo.war 权限；准备金 {fmt(pack.war.declare.corp.fee)} 币（军团主账户），准备期 {pack.war.declare.corp.prepareS / 3600} 小时，持续 {pack.war.declare.corp.durationDays} 天可续期。只影响合法目标和颜色。
      </div>
      <div className="row">
        对方军团编号 <input className="num" value={corpTarget} onChange={(e) => setCorpTarget(e.target.value)} />
        <button onClick={() => void call(MsgType.CorpWarAction, { action: 'declare', targetCorpId: Number(corpTarget) })}>军团宣战</button>
      </div>
    </div>
  );
}
