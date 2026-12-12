import { useEffect, useMemo, useRef, useState } from 'react';
import type { ItemView, LocationRef } from '@xj/shared/asset/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { MsgType } from '@xj/shared/protocol/messages';
import type { SkillsView, TrainingLedgerEntry, TrainingLedgerPage } from '@xj/shared/skills/types';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { useContainer } from '../inventory/ItemActions';
import { ItemIcon } from '../inventory/widgets';
import {
  IMPLANT_GRADE_NAME,
  IMPLANT_SLOT_NAME,
  implantEffectText,
  implantInstallDisabled,
  implantSpecOf,
  installImplant,
  ledgerText,
  mergeLedger,
  NEURAL_SKILL,
  nextBeforeId,
  trainingBonusPct,
  useImplants,
} from './implantState';

const pack = loadConfigPack();
const fmt = (n: number) => Math.round(n).toLocaleString('zh-CN');
const fmtTime = (t: number) => new Date(t).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

/**
 * 技能窗口“植入体”页签（《操作与界面设计》技能行；《成长、探索与 PvE 设计》2.1）：
 * 6 个槽位、本次登录安装过的植入体、本站机库里可安装的植入体（安装后拆不下，同槽位旧植入体销毁）。
 */
export function ImplantPanel({ v }: { v: SkillsView | null }) {
  const changed = useUi((s) => s.dataVersion.skills);
  const [boosts,setBoosts] = useState<import('@xj/shared/skills/boosters').ActiveBooster[]>([]);
  useEffect(() => {
    let current = true;
    const query = () => void act.conn.request(MsgType.BoosterQuery).then((r) => {
      if (r.ok && current) setBoosts((r.payload as {active:typeof boosts}).active);
    });
    query();
    const timer = window.setInterval(query,30000);
    return () => {current=false; window.clearInterval(timer);};
  },[changed]);
  const stationId = useUi((s) => s.location?.stationId ?? null);
  const neural = useUi((s) => s.skillLevels[NEURAL_SKILL] ?? 0);
  const installed = useImplants((s) => s.installed);
  const [confirm, setConfirm] = useState<ItemView | null>(null);
  const hangarLoc = useMemo<LocationRef | null>(() => (stationId != null ? { kind: 'hangar', stationId } : null), [stationId]);
  const hangar = useContainer(hangarLoc);
  const implants = (hangar?.view?.items ?? []).filter((it) => implantSpecOf(pack, it.typeKey));
  const bonus = v ? trainingBonusPct(v.speedPerHour, pack.training.realtimePerHour) : null;
  return (
    <div className="sk-pad">
      <div className="row dim">
        「神经适配」{neural} 级：可安装{neural >= 5 ? '基础、精制、卓越' : neural >= 3 ? '基础、精制' : neural >= 1 ? '基础' : '（还不能安装，先学神经适配）'}档位。植入体只能停靠时安装，装上后拆不下；同槽位原有的植入体会被销毁。
      </div>
      {bonus != null && <div className="row">当前学识类加成：训练速度 {bonus > 0 ? `+${bonus}` : bonus}%（由训练速度换算）</div>}
      <h4>槽位</h4>
      {boosts.map((b) => <p key={b.kind}>强化剂 · {pack.boosters.types[b.kind].name}（至 {fmtTime(b.expiresAt)}）
        {b.penalty && ` · 副作用：${pack.boosters.types[b.penalty].name} −${pack.boosters.penaltyPct}%`}</p>)}
      <table className="grid">
        <tbody>
          {IMPLANT_SLOT_NAME.map((nm, i) => {
            const key = installed[i + 1];
            const spec = key ? implantSpecOf(pack, key) : null;
            return (
              <tr key={nm} data-acquire={key ?? undefined}>
                <td style={{ width: 80 }}>
                  {i + 1}. {nm}
                </td>
                <td>{key ? `${pack.names[key] ?? key}${spec ? `（${IMPLANT_GRADE_NAME[spec.grade]}）` : ''}` : <span className="dim">—</span>}</td>
                <td className="dim">{spec ? implantEffectText(spec) : ''}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="dim">槽位里只列出本次登录安装过的植入体；之前装好的以训练速度和战斗属性为准。</div>
      <h4>本站机库里的植入体</h4>
      {stationId == null ? (
        <div className="dim">停靠空间站后在这里安装；也可以在物品栏右键植入体选“安装植入体”。</div>
      ) : !implants.length ? (
        <div className="dim">本站机库里没有植入体。</div>
      ) : (
        <table className="grid">
          <tbody>
            {implants.map((it) => {
              const spec = implantSpecOf(pack, it.typeKey)!;
              const why = implantInstallDisabled(pack, it, { dockedStationId: stationId, neuralLevel: neural });
              return (
                <tr key={it.id} data-acquire={it.typeKey}>
                  <td>
                    <span className="sk-item">
                      <ItemIcon typeKey={it.typeKey} size={20} />
                      {pack.names[it.typeKey] ?? it.typeKey} × {it.quantity}
                    </span>
                  </td>
                  <td>
                    {IMPLANT_SLOT_NAME[spec.slot - 1]} · {IMPLANT_GRADE_NAME[spec.grade]}
                  </td>
                  <td className="dim">{implantEffectText(spec)}</td>
                  <td>
                    <button disabled={!!why} title={why ?? ''} onClick={() => setConfirm(it)}>
                      安装
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {confirm && (
        <div className="sk-confirm">
          安装 <b>{pack.names[confirm.typeKey] ?? confirm.typeKey}</b> 到{IMPLANT_SLOT_NAME[(implantSpecOf(pack, confirm.typeKey)?.slot ?? 1) - 1]}槽？装上后拆不下，该槽位原有的植入体会被销毁。
          <button
            className="primary"
            onClick={() => {
              const it = confirm;
              setConfirm(null);
              void installImplant(pack, it);
            }}
          >
            安装
          </button>
          <button onClick={() => setConfirm(null)}>取消</button>
        </div>
      )}
    </div>
  );
}

/** 技能窗口“训练点流水”页签（TrainingLedgerQuery 407）：每笔训练点的增减、余额、来源；往前翻页。 */
export function LedgerPanel() {
  const ver = useUi((s) => s.dataVersion.skills);
  const [entries, setEntries] = useState<TrainingLedgerEntry[]>([]);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const load = (beforeId: number | null) => {
    const my = ++seq.current;
    void act.conn.request(MsgType.TrainingLedgerQuery, beforeId != null ? { beforeId } : {}).then((r) => {
      if (my !== seq.current) return;
      if (!r.ok) return setError('读取流水失败');
      const page = r.payload as TrainingLedgerPage;
      setError(null);
      setEntries((cur) => (beforeId == null ? mergeLedger([], page) : mergeLedger(cur, page)));
      setMore(page.more);
    });
  };
  useEffect(() => load(null), [ver]);
  const before = nextBeforeId(entries, more);
  return (
    <div className="sk-pad">
      <table className="grid">
        <thead>
          <tr>
            <th>时间</th>
            <th>说明</th>
            <th className="num">变化</th>
            <th className="num">余额</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => (
            <tr key={e.id}>
              <td className="mono dim">{fmtTime(e.at)}</td>
              <td>{ledgerText(pack, e)}</td>
              <td className={`num mono ${e.delta >= 0 ? 'sk-plus' : 'sk-minus'}`}>
                {e.delta > 0 ? '+' : ''}
                {fmt(e.delta)}
              </td>
              <td className="num mono">{fmt(e.balanceAfter)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {error && <div className="dim">{error}</div>}
      {!error && !entries.length && <div className="dim">还没有训练点流水。</div>}
      {before != null && (
        <div className="row">
          <button onClick={() => load(before)}>更早的记录</button>
        </div>
      )}
    </div>
  );
}
