import { useEffect, useState } from 'react';
import type { AllianceWarActionRequest } from '@xj/shared/alliance/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { MsgType } from '@xj/shared/protocol/messages';
import type { ContactSearchResult } from '@xj/shared/social/types';
import { alliancePartyKey, type WarQueryResult, type WarView } from '@xj/shared/war/types';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { WarPeacePanel } from './WarPeacePanel';

const rules = loadConfigPack().war.declare.corp;

export function AllianceWarPanel({ allianceId, onDone }: { allianceId: number; onDone: () => void }) {
  const version = useUi((s) => s.m6Version.war);
  const mine = alliancePartyKey(allianceId);
  const [query, setQuery] = useState('');
  const [targets, setTargets] = useState<ContactSearchResult['results']>([]);
  const [targetKey, setTargetKey] = useState('');
  const [wars, setWars] = useState<WarView[]>([]);
  const load = () => { void act.conn.request(MsgType.WarQuery).then((r) => {
    if (r.ok) setWars((r.payload as WarQueryResult).wars.filter((w) => w.status !== 'ended' && (w.a === mine || w.b === mine)));
  }); };
  useEffect(load, [version, mine]);

  const run = async (request: AllianceWarActionRequest) => {
    if ((await act.req(MsgType.AllianceWarAction, request)).ok) { load(); onDone(); }
  };
  const search = async (e: React.FormEvent) => {
    e.preventDefault();
    const result = await act.req(MsgType.ContactSearch, { name: query });
    if (result.ok) {
      setTargetKey('');
      setTargets((result.payload as ContactSearchResult).results.filter((r) => r.targetType === 'corp' || (r.targetType === 'alliance' && r.targetId !== allianceId)));
    }
  };
  const pay = `从联盟金库支付 ${rules.fee.toLocaleString('zh-CN')} 币`;
  const declare = () => {
    const target = targets.find((item) => `${item.targetType}:${item.targetId}` === targetKey);
    if (!target || (target.targetType !== 'corp' && target.targetType !== 'alliance')) return;
    if (confirm(`对「${target.name}」宣战并${pay}？`)) void run({ action: 'declare', targetType: target.targetType, targetId: target.targetId });
  };
  return <section>
    <h4>联盟宣战</h4>
    <form className="row" onSubmit={(e) => void search(e)}>
      <input aria-label="目标军团或联盟" placeholder="按名称查找军团或联盟" required value={query} onChange={(e) => setQuery(e.target.value)} />
      <button>查找</button>
    </form>
    {targets.length > 0 && <div className="row">
      <select aria-label="宣战目标" value={targetKey} onChange={(e) => setTargetKey(e.target.value)}>
        <option value="">选择目标</option>
        {targets.map((r) => <option key={`${r.targetType}:${r.targetId}`} value={`${r.targetType}:${r.targetId}`}>{r.name} · {r.targetType === 'corp' ? '军团' : '联盟'}</option>)}
      </select>
      <button className="danger" disabled={!targetKey} onClick={declare}>宣战</button>
      <span className="dim">准备期 {rules.prepareS / 3600} 小时 · 持续 {rules.durationDays} 天</span>
    </div>}
    {wars.map((war) => <div className="row" key={war.id}>
      <span>{war.a === mine ? war.bName : war.aName} · {war.status === 'preparing' ? '准备期' : '交战中'}</span>
      {war.attacker === mine && <>
        <button onClick={() => confirm(`续期并${pay}？`) && void run({ action: 'renew', warId: war.id })}>续期</button>
        <button onClick={() => confirm('确定取消宣战？') && void run({ action: 'cancel', warId: war.id })}>取消宣战</button>
      </>}
    </div>)}
    <WarPeacePanel party={mine} />
  </section>;
}
