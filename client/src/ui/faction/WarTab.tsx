import { useEffect, useState } from 'react';
import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { CaptiveView } from '@xj/shared/military/types';
import { allianceIdOfParty, type DiplomacyQueryResult, type WarQueryResult, type WarView } from '@xj/shared/war/types';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { systemName } from '../battle/battleLogic';
import { countdown } from './NationTab';

const fmt = (n: number) => Math.round(n).toLocaleString('zh-CN');
const KIND_NAME = { npc: '对 NPC 势力', nation: '玩家势力之间', corp: '军团宣战' } as const;
const STATUS_NAME = { preparing: '准备期', active: '交战中', ended: '已结束' } as const;

/** 我方在这场战争里是哪一边（self 是我所在的势力键或军团键） */
export function sideOf(w: Pick<WarView, 'a' | 'b'>, self: string | null): 'a' | 'b' | null {
  return self === w.a ? 'a' : self === w.b ? 'b' : null;
}

/**
 * 势力窗口“势力战争”页签（M6 任务 22）：交战列表、双方战争分数、厌战度、讨伐预警（集结星系、预计到达）、提出和谈（停战天数、赔款）、
 * 招安邀请与接受、俘虏的指挥官（释放、劝降，2026-12-09 补）。消息 WarQuery 512、DiplomacyAction 511、AmnestyRespond 513，收到 WarUpdate 251 时刷新。
 */
export function WarTab() {
  const ver = useUi((s) => s.m6Version.war);
  const [wars, setWars] = useState<WarView[]>([]);
  const [d, setD] = useState<DiplomacyQueryResult | null>(null);
  const [terms, setTerms] = useState<Record<number, { truce: string; pay: string }>>({});
  const load = () => {
    void act.conn.request(MsgType.WarQuery, {}).then((r) => r.ok && setWars((r.payload as WarQueryResult).wars));
    void act.conn.request(MsgType.DiplomacyQuery, {}).then((r) => r.ok && setD(r.payload as DiplomacyQueryResult));
  };
  useEffect(load, [ver]);
  const call = async (type: MsgType, p: object) => {
    if ((await act.req(type, p)).ok) load();
  };
  const now = Date.now();
  const self = d?.self ?? null;
  const name = (k: string, fallback: string) => FACTION_NAME[k as FactionKey] ?? fallback;
  const amnesty = (d?.treaties ?? []).filter((t) => t.kind === 'amnesty' && t.receiver === self && t.status === 'proposed');
  return (
    <div className="fc-pad">
      {amnesty.map((t) => (
        <div key={t.id} className="row warn">
          {name(t.proposer, t.proposer)}提出招安：领土并入该势力、领袖获得高级爵位、成员改为效忠该势力
          <button onClick={() => confirm('接受招安后玩家势力并入 NPC 势力，不能撤销。确定？') && void call(MsgType.AmnestyRespond, { treatyId: t.id, accept: true })}>接受</button>
          <button onClick={() => void call(MsgType.AmnestyRespond, { treatyId: t.id, accept: false })}>拒绝</button>
        </div>
      ))}
      {!wars.length && <div className="fc-msg">没有进行中的战争</div>}
      {wars.map((w) => {
        const side = w.viewerSide ?? sideOf(w, self);
        const kind = allianceIdOfParty(w.a) != null || allianceIdOfParty(w.b) != null ? '联盟宣战' : KIND_NAME[w.kind];
        const mine = side === 'a' ? w.scoreA : w.scoreB;
        const theirs = side === 'a' ? w.scoreB : w.scoreA;
        const t = terms[w.id] ?? { truce: '14', pay: '0' };
        return (
          <div key={w.id} className="war-card">
            <div className="row">
              <b>
                {name(w.a, w.aName)} vs {name(w.b, w.bName)}
              </b>
              <span className="dim">
                {kind} · {STATUS_NAME[w.status]}
                {w.status === 'preparing' && `（${countdown(w.startsAt, now)}后开战）`}
                {w.fullWar && ' · 全面战争'}
              </span>
            </div>
            <div className="row mono">
              战争分数 {name(w.a, w.aName)} {fmt(w.scoreA)} : {fmt(w.scoreB)} {name(w.b, w.bName)}
              {side && <span className={mine >= theirs ? 'ok' : 'warn'}>（我方{mine >= theirs ? '领先' : '落后'} {fmt(Math.abs(mine - theirs))}）</span>}
            </div>
            {w.weariness != null && (
              <div className="row">
                NPC 厌战度 <div className="fc-bar" style={{ width: 160, display: 'inline-block' }}><div style={{ width: `${w.weariness}%` }} /></div> <span className="mono">{Math.round(w.weariness)}</span>
                {w.difficulty && <span className="dim">讨伐难度 {w.difficulty.min.toFixed(2)}～{w.difficulty.max.toFixed(2)}</span>}
                {w.punitive && <span className="dim">讨伐 已派 {w.punitive.sent} 支、打退 {w.punitive.repelled} 支</span>}
              </div>
            )}
            {w.punitiveWarnings.map((p, i) => (
              <div key={i} className="row warn">
                讨伐舰队在 {systemName(p.musterSystemId)} 集结，预计 {countdown(p.etaAt, now)}后抵达目标星球 #{p.targetPlanetId}
              </div>
            ))}
            {w.canProposePeace && side && (
              <div className="row">
                和谈：停战 <input className="num" value={t.truce} onChange={(e) => setTerms({ ...terms, [w.id]: { ...t, truce: e.target.value } })} /> 天，对方赔款{' '}
                <input className="num" value={t.pay} onChange={(e) => setTerms({ ...terms, [w.id]: { ...t, pay: e.target.value } })} /> 币
                <button
                  onClick={() => {
                    const other = side === 'a' ? w.b : w.a;
                    const termsList: object[] = [{ kind: 'truce', days: Number(t.truce) }];
                    if (Number(t.pay) > 0) termsList.push({ kind: 'reparation', payer: other, payee: self, amount: Number(t.pay) });
                    void call(MsgType.DiplomacyAction, { action: 'proposePeace', warId: w.id, terms: termsList });
                  }}
                >
                  提出和谈
                </button>
                {w.pendingTreatyId != null && <span className="dim">已有待回复的和谈提议 #{w.pendingTreatyId}</span>}
              </div>
            )}
          </div>
        );
      })}
      <Captives />
    </div>
  );
}

/** 劝降按钮的说明：冷却中显示剩余时间，否则显示成功率 */
export function persuadeText(c: Pick<CaptiveView, 'persuadeAt' | 'persuadeChance'>, now: number): { ready: boolean; text: string } {
  if (c.persuadeAt > now) return { ready: false, text: `${countdown(c.persuadeAt, now)}后可再劝降` };
  return { ready: true, text: `成功率 ${Math.round(c.persuadeChance * 100)}%` };
}

/**
 * 俘虏的指挥官（M6 任务 8 的界面，2026-12-09 补；8.5）：我方（本人或所在玩家势力）俘获的 NPC 指挥官，可释放或劝降（成功则归我方），
 * 30 天后自动释放。消息 CaptiveAction 523（不带 commanderId = 查询）。
 */
function Captives() {
  const ver = useUi((s) => s.m6Version.war);
  const [list, setList] = useState<CaptiveView[]>([]);
  const load = () => void act.conn.request(MsgType.CaptiveAction, {}).then((r) => r.ok && setList((r.payload as { captives: CaptiveView[] }).captives));
  useEffect(load, [ver]);
  const call = async (commanderId: number, action: 'release' | 'persuade') => {
    if ((await act.req(MsgType.CaptiveAction, { commanderId, action })).ok) load();
  };
  if (!list.length) return null;
  const now = Date.now();
  return (
    <>
      <h4>俘虏的指挥官</h4>
      <table className="fc-table">
        <tbody>
          {list.map((c) => {
            const p = persuadeText(c, now);
            return (
              <tr key={c.commanderId}>
                <td>
                  {c.name}（{c.level} 级）
                </td>
                <td>原属 {c.formerOwner}</td>
                <td className="dim">{countdown(c.autoReleaseAt, now)}后自动释放</td>
                <td>
                  <button disabled={!p.ready} onClick={() => void call(c.commanderId, 'persuade')}>
                    劝降
                  </button>
                  <span className="dim">{p.text}</span>
                  <button onClick={() => confirm(`释放「${c.name}」？`) && void call(c.commanderId, 'release')}>释放</button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}
