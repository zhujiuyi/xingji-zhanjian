import { useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { Delegation } from '@xj/shared/military/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { world } from '../../state/world';
import { TURRET_RULE_LABELS } from '../structure/structureLogic';
import { keepAll, structureGrantors, structureRulesPayload, visibleTurrets, type RuleChoice, type RuleChoices } from './delegationStructureLogic';

const pack = loadConfigPack();

/**
 * 托管授权页里的“建筑操作”（DelegationStructureRules 396）：收到带“建筑操作”权限的授权时显示，
 * 选一座建筑（当前星系看得到的炮台建筑，或填建筑编号），设置炮台交战规则（不改 / 开 / 关）。
 * 服务器核对授权人对该建筑所属军团有“管理建筑”权限，改动记进托管记录并通知授权人。
 */
export function DelegationStructureRules({ received }: { received: readonly Delegation[] }) {
  useUi((s) => s.tick);
  const grantors = structureGrantors(received);
  const [idText, setIdText] = useState('');
  const [choices, setChoices] = useState<RuleChoices>(keepAll);
  const [busy, setBusy] = useState(false);
  if (!grantors.length) return null;
  const turrets = visibleTurrets([...world.entities.values()].map((e) => e.snap), pack);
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
      <h4 style={{ marginTop: 0 }}>建筑操作</h4>
      <div className="dim">替 {grantors.map((g) => g.name).join('、')} 设置其军团建筑的炮台交战规则（授权人要有该军团的“管理建筑”权限）。</div>
      <div className="row">
        <b>建筑</b>
        <select value={turrets.some((t) => String(t.structureId) === idText) ? idText : ''} onChange={(e) => setIdText(e.target.value)}>
          <option value="">{turrets.length ? '选择当前星系的炮台建筑' : '当前星系看不到炮台建筑'}</option>
          {turrets.map((t) => (
            <option key={t.structureId} value={t.structureId}>
              [{t.ticker}] {t.name} #{t.structureId}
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
