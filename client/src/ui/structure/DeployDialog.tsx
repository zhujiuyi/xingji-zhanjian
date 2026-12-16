import { useEffect, useState } from 'react';
import type { ItemView } from '@xj/shared/asset/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { structureDeployTimeS } from '@xj/shared/formulas/structure';
import { dist } from '@xj/shared/math/vec3';
import type { NationFoundPreview } from '@xj/shared/nation/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { StructureResult, StructureSlotsView } from '@xj/shared/structure/types';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import { renderPos } from '../../net/prediction';
import { useUi } from '../../state/store';
import { world } from '../../state/world';
import { formatDistance } from '../overviewRows';
import { blockedText, bodyDistance, fmtDuration, kitTypeOf, slotOptions, structureTimer, structureTypeName, type SlotOption } from './structureLogic';
import { openStructureWindow, structureReq, useStructures } from './structureState';

const pack = loadConfigPack();
const map = loadStarMap();

/**
 * 部署建筑（M5 任务 17）：货舱里的建筑套件右键“部署”。选本星系的星球 → 设施位（StructureSlotsQuery 491，
 * 不能部署的原因中文化）→ 确认（StructureDeploy 492）→ 显示部署读条，可打开建筑管理窗口。
 * 普通建筑按封地规则选址，势力核心沿用建国预览。服务器最终校验部署。
 */
export function DeployDialog(props: { item: ItemView; onClose: () => void }) {
  useUi((s) => s.tick);
  const systemId = useUi((s) => s.location?.systemId ?? null);
  const skill = useUi((s) => s.skillLevels[pack.structure.deploySkill] ?? 0);
  const t = kitTypeOf(props.item.typeKey, pack);
  const foundingCore = t?.key === pack.nation.coreStructureType;
  const [planetId, setPlanetId] = useState<number | null>(null);
  const [gateId, setGateId] = useState<number | null>(null);
  const [slots, setSlots] = useState<StructureSlotsView | null>(null);
  const [pick, setPick] = useState<SlotOption | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [doneId, setDoneId] = useState<number | null>(null);
  const done = useStructures((s) => (doneId != null ? s.views[doneId] : undefined));

  const me = world.me();
  const shipPos = me ? renderPos(me.pred) : null;
  const system = systemId == null ? undefined : map.systems[systemId];
  const planets = (systemId != null ? (map.systems[systemId]?.planetIds ?? []) : []).map((id) => map.planets[id]).filter(Boolean);
  const gates = t?.key === 'beaconTower' ? system?.gateIds.map(id => map.gates[id]) ?? [] : [];
  const gate = gateId == null ? undefined : gates.find(g => g.id === gateId);
  const gateName = (id: number) => `通往 ${map.systems[map.gates[id].destSystemId].name} 的星门`;
  const nearest = (pid: number) => {
    const p = map.planets[pid];
    const ds = [bodyDistance(p, null, shipPos), ...p.moons.map((_, i) => bodyDistance(p, i, shipPos))].filter((x): x is number => x != null);
    return ds.length ? Math.min(...ds) : null;
  };
  // 默认选最近的星球
  useEffect(() => {
    if (planetId != null || !planets.length) return;
    let best = planets[0].id;
    for (const p of planets) if ((nearest(p.id) ?? Infinity) < (nearest(best) ?? Infinity)) best = p.id;
    setPlanetId(best);
  }, [systemId]);
  useEffect(() => {
    setSlots(null);
    setPick(null);
    if (planetId == null) return;
    let active = true;
    const load = async () => {
      const r = await act.conn.request(MsgType.StructureSlotsQuery, { planetId });
      if (!active) return;
      if (!r.ok) {
        act.showError(r);
        return;
      }
      const view = r.payload as StructureSlotsView;
      if (foundingCore && view.blocked === 'notOwnFief') {
        const preview = await act.conn.request(MsgType.NationFoundPreview, { planetId });
        if (!active) return;
        if (preview.ok && (preview.payload as NationFoundPreview).blocks.length === 0) {
          setSlots({ ...view, blocked: null });
          return;
        }
      }
      setSlots(view);
    };
    void load();
    return () => { active = false; };
  }, [planetId, foundingCore]);

  const planet = planetId != null ? map.planets[planetId] : null;
  const opts = slots && planet ? slotOptions(slots, planet, t, pack) : [];
  const timeS = t ? structureDeployTimeS(t, pack.structure, skill) : 0;
  const range = pack.structure.rangeM;
  const pickDist = gate ? (shipPos ? dist(gate.pos, shipPos) : null) : pick && planet ? bodyDistance(planet, pick.moonIndex, shipPos) : null;

  const deploy = async () => {
    if ((!gate && !pick) || planetId == null) return;
    setBusy(true);
    try {
      const r = await structureReq(MsgType.StructureDeploy, {
        itemId: props.item.id,
        planetId: gate ? system!.capitalPlanetId : planetId,
        moonIndex: gate ? null : pick!.moonIndex,
        slot: gate ? 0 : pick!.slot,
        ...(gate ? { gateId: gate.id } : {}),
        ...(name.trim() ? { name: name.trim() } : {}),
      });
      const s = r.ok ? (r.payload as StructureResult).structure : null;
      if (s) {
        setDoneId(s.id);
        useUi.getState().toast(`开始部署 ${s.name}，读条 ${fmtDuration(timeS)}`, 'info');
      }
    } finally {
      setBusy(false);
    }
  };

  const timer = done ? structureTimer(done, pack, Date.now(), skill) : null;
  return (
    <div
      className="inv-modal"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div className="inv-dialog" style={{ width: 420 }} onKeyDown={(e) => e.code === 'Escape' && (e.stopPropagation(), props.onClose())}>
        <div className="dlg-title">部署 {t ? structureTypeName(pack, t.key) : props.item.typeKey}</div>
        {doneId != null ? (
          <>
            <div>{done ? `「${done.name}」部署中` : '已开始部署'}</div>
            {timer && (
              <div style={{ position: 'relative', height: 16, background: 'rgba(10, 18, 28, 0.85)', border: '1px solid var(--border-subtle)', borderRadius: 2 }}>
                <div style={{ width: `${timer.frac * 100}%`, height: '100%', background: 'var(--warn)', borderRadius: 2 }} />
                <span className="mono" style={{ position: 'absolute', inset: 0, textAlign: 'center', fontSize: 11, lineHeight: '16px' }}>
                  剩余 {fmtDuration(timer.remainingS)}
                </span>
              </div>
            )}
            <div style={{ color: 'var(--text2)', fontSize: 12 }}>部署期间血量只有 50%、不能开火，可以被攻击；被摧毁则套件损失。读条结束后要加燃料才会运行。</div>
            <div className="btns">
              <button onClick={props.onClose}>关闭</button>
              <button
                className="active"
                onClick={() => {
                  openStructureWindow(doneId);
                  props.onClose();
                }}
              >
                打开建筑管理
              </button>
            </div>
          </>
        ) : (
          <>
            <div style={{ color: 'var(--text2)', fontSize: 12 }}>
              {foundingCore
                ? '势力核心按建国条件选址，可在势力窗口预览目标星球。'
                : '只能建在本军团持有的封地星球上，高安星系不能建。'}
              舰船要在目标天体 {formatDistance(range)} 内。预计读条 {fmtDuration(timeS)}
              {skill > 0 ? `（部署工程 ${skill} 级）` : ''}。
            </div>
            {gates.length > 0 && <label className="row">
              安放点
              <select value={gateId ?? ''} onChange={e => setGateId(e.target.value ? Number(e.target.value) : null)}>
                <option value="">星球或卫星设施位</option>
                {gates.map(g => <option key={g.id} value={g.id}>{gateName(g.id)}</option>)}
              </select>
            </label>}
            {!gate && <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              星球
              <select style={{ flex: 1 }} value={planetId ?? ''} onChange={(e) => setPlanetId(Number(e.target.value))}>
                {!planets.length && <option value="">本星系没有星球</option>}
                {planets.map((p) => {
                  const d = nearest(p.id);
                  return (
                    <option key={p.id} value={p.id}>
                      {p.name}
                      {d != null ? ` · ${formatDistance(d)}` : ''}
                      {d != null && d <= range ? ' · 在范围内' : ''}
                    </option>
                  );
                })}
              </select>
            </label>}
            {!gate && slots?.blocked && <div style={{ color: 'var(--danger)' }}>{blockedText(slots.blocked)}</div>}
            {!gate && <div style={{ maxHeight: 180, overflow: 'auto', border: '1px solid var(--border)', borderRadius: 4 }}>
              {!slots && <div style={{ padding: 6, color: 'var(--text3)' }}>读取设施位…</div>}
              {opts.map((o) => {
                const d = planet ? bodyDistance(planet, o.moonIndex, shipPos) : null;
                const sel = pick?.moonIndex === o.moonIndex && pick?.slot === o.slot;
                return (
                  <div
                    key={`${o.moonIndex}-${o.slot}`}
                    title={o.disabled ?? ''}
                    onClick={() => !o.disabled && setPick(o)}
                    style={{
                      display: 'flex',
                      gap: 8,
                      padding: '4px 6px',
                      cursor: o.disabled ? 'default' : 'pointer',
                      color: o.disabled ? 'var(--text3)' : undefined,
                      background: sel ? 'rgba(178, 58, 58, 0.25)' : undefined,
                    }}
                  >
                    <span style={{ flex: 1 }}>{o.label}</span>
                    <span style={{ fontSize: 12 }}>{o.disabled ?? '空闲'}</span>
                    <span className="mono" style={{ fontSize: 12, color: d != null && d > range ? 'var(--warn)' : 'var(--text2)' }}>
                      {d != null ? formatDistance(d) : ''}
                    </span>
                  </div>
                );
              })}
            </div>}
            <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              名称
              <input style={{ flex: 1 }} maxLength={40} placeholder={t ? structureTypeName(pack, t.key) : ''} value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <div className="note">{(gate || pick) && pickDist != null && pickDist > range ? `离${gate ? gateName(gate.id) : pick!.label}还有 ${formatDistance(pickDist)}，先飞到 ${formatDistance(range)} 内` : ''}</div>
            <div className="btns">
              <button onClick={props.onClose}>取消</button>
              <button className="active" disabled={(!gate && !pick) || busy || !t} onClick={() => void deploy()}>
                {busy ? '部署中…' : '确认部署'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
