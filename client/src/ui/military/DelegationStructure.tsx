import { useEffect, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { Delegation } from '@xj/shared/military/types';
import type { DelegatedStructureList } from '@xj/shared/structure/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { TURRET_RULE_LABELS } from '../structure/structureLogic';
import { delegatedTurrets, keepAll, structureGrantors, structureRulesPayload, type RuleChoice, type RuleChoices } from './delegationStructureLogic';

const pack = loadConfigPack();

/**
 * 托管授权页里的“建筑操作”（DelegationStructureRules 396）：收到带“建筑操作”权限的授权时显示，
 * 查询授权人军团在各星系的建筑，再设置炮台交战规则。
 * 服务器核对授权人对该建筑所属军团有“管理建筑”权限，改动记进托管记录并通知授权人。
 */
export function DelegationStructureRules({ received }: { received: readonly Delegation[] }) {
  const grantors = structureGrantors(received);
  const [selected, setSelected] = useState<number | null>(null);
  const grantorId = grantors.find((g) => g.id === selected)?.id ?? grantors[0]?.id;
  if (grantorId == null) return null;
  return (
    <div className="mil-form">
      <h4 style={{ marginTop: 0 }}>建筑操作</h4>
      <label>授权人 <select value={grantorId} onChange={(e) => setSelected(Number(e.target.value))}>
        {grantors.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
      </select></label>
      <TurretForm key={grantorId} grantorId={grantorId} />
    </div>
  );
}

function TurretForm({ grantorId }: { grantorId: number }) {
  const [list, setList] = useState<DelegatedStructureList | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    let current = true;
    void act.conn.request(MsgType.StructureQuery, { grantorId }).then((r) => {
      if (!current) return;
      if (r.ok) setList(r.payload as DelegatedStructureList);
      else setUnavailable(true);
    }).catch(() => { if (current) setUnavailable(true); });
    return () => { current = false; };
  }, [grantorId]);
  const [idText, setIdText] = useState('');
  const [choices, setChoices] = useState<RuleChoices>(keepAll);
  const [busy, setBusy] = useState(false);
  const turrets = list ? delegatedTurrets(list, pack) : [];
  const structureId = Number(idText);
  const payload = structureRulesPayload(structureId, choices);
  const submit = async () => {
    if (!payload || busy) return;
    setBusy(true);
    const r = await act.req(MsgType.DelegationStructureRules, payload);
    setBusy(false);
    if (r.ok) {
      useUi.getState().toast('炮台交战规则已修改，授权人会收到通知', 'info');
      setChoices(keepAll());
    }
  };
  return (
    <div className="mil-form">
      <div className="row">
        <b>建筑</b>
        <select value={turrets.some((t) => String(t.id) === idText) ? idText : ''} onChange={(e) => setIdText(e.target.value)}>
          <option value="">{unavailable ? '当前无法查看授权建筑' : !list ? '正在查询建筑…' : turrets.length ? '选择军团炮台' : '该军团没有炮台建筑'}</option>
          {turrets.map((t) => (
            <option key={t.id} value={t.id}>
              [{t.ticker}] {t.name} #{t.id}
            </option>
          ))}
        </select>
        <span className="dim">或编号</span>
        <input style={{ width: 90 }} inputMode="numeric" value={idText} onChange={(e) => /^\d*$/.test(e.target.value) && setIdText(e.target.value)} />
      </div>
      {TURRET_RULE_LABELS.map((r) => (
        <div key={r.key} className="row" title={r.hint}>
          <span style={{ width: 100 }}>{r.label}</span>
          {(['keep', 'on', 'off'] as RuleChoice[]).map((c) => (
            <label key={c}>
              <input type="radio" checked={choices[r.key] === c} onChange={() => setChoices({ ...choices, [r.key]: c })} />
              {c === 'keep' ? '不改' : c === 'on' ? '开' : '关'}
            </label>
          ))}
          <span className="dim">{r.hint}</span>
        </div>
      ))}
      <div className="row">
        <button className="primary" disabled={!payload || busy} title={!idText ? '先选建筑' : payload ? '' : '没有要改的规则'} onClick={() => void submit()}>
          修改交战规则
        </button>
      </div>
    </div>
  );
}
