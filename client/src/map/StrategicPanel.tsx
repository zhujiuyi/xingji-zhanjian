import { useEffect, useState } from 'react';
import { useFleetGroups } from '../ui/military/FleetGroupsTab';
import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import { NPC_FACTION_CODE, NPC_FLEET_OWNER_BASE, type FleetSupplyView, type StrategicOrderKind } from '@xj/shared/military/types';
import type { WarView } from '@xj/shared/war/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../game/actions';
import { loadStarMap } from '@xj/shared/world/starMap';
import { useUi } from '../state/store';
import { useMapUi } from './mapState';
import {
  agoText,
  cancelOrders,
  issue,
  issueSiege,
  previewTo,
  refreshStrategic,
  RELATION_COLOR,
  selectFleet,
  STRATEGIC_COMMANDS,
  useStrategic,
} from './strategicState';
import { EscortPicker } from './EscortPicker';

const map = loadStarMap();
const STATUS: Record<string, string> = { docked: '停靠', garrison: '驻守', marching: '行军', combat: '交战', retreating: '撤退' };
const REL: Record<string, string> = { own: '己方', friendly: '友方', hostile: '敌对', neutral: '中立' };
const sysName = (id: number | null) => (id != null ? (map.systems[id]?.name ?? '') : '');
const fmtEta = (t: number) => {
  const s = Math.max(0, Math.round((t - Date.now()) / 1000));
  return s >= 60 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${s} 秒`;
};

/** 战略地图左侧的舰队列表（己方 / 友方可选中，Shift 或 Ctrl 加选；敌方和中立只看）与正在交战的星系。 */
/** NPC 势力军队的舰队所有者（编码 −(10 亿 + 势力代码)，M6 任务 23） */
export function npcFactionOfOwner(ownerId: number): FactionKey | null {
  if (ownerId > -NPC_FLEET_OWNER_BASE) return null;
  return (Object.keys(NPC_FACTION_CODE) as FactionKey[]).find((k) => NPC_FACTION_CODE[k] === -ownerId - NPC_FLEET_OWNER_BASE) ?? null;
}

/** 讨伐预警（M6 任务 23）：我方交战中的讨伐舰队集结地点和预计到达时间；点一下定位集结星系 */
export function StrategicWarnings() {
  const ver = useUi((s) => s.m6Version.war);
  const [wars, setWars] = useState<WarView[]>([]);
  useEffect(() => void act.conn.request(MsgType.WarQuery, {}).then((r) => r.ok && setWars((r.payload as { wars: WarView[] }).wars)), [ver]);
  const now = Date.now();
  const list = wars.flatMap((w) => w.punitiveWarnings.filter((p) => p.etaAt > now).map((p) => ({ ...p, w })));
  const full = wars.filter((w) => w.fullWar);
  if (!list.length && !full.length) return null;
  return (
    <section className="map-sec">
      <h3>战争预警</h3>
      {full.map((w) => (
        <div key={`f${w.id}`} className="map-dim" style={{ color: '#E5484D' }}>
          {w.aName} 与 {w.bName}：全面战争
        </div>
      ))}
      {list.map((p, i) => (
        <div key={i} className="map-fleet other" onClick={() => useMapUi.getState().set({ selected: p.musterSystemId })}>
          <span className="dot" style={{ background: '#E5484D' }} />
          <span className="map-grow">讨伐舰队集结于 {sysName(p.musterSystemId)}</span>
          <span className="map-dim">约 {Math.max(0, Math.round((p.etaAt - now) / 3_600_000))} 小时后到达</span>
        </div>
      ))}
    </section>
  );
}

/** 补给档的颜色（舰队边框，M6 任务 14） */
export const SUPPLY_COLOR: Record<string, string> = { full: '#30A46C', low: '#F5A524', critical: '#E5484D' };

export function StrategicFleetList() {
  const fleets = useStrategic((s) => s.fleets);
  const groups = useFleetGroups();
  const [supply, setSupply] = useState<Map<number, FleetSupplyView>>(new Map());
  const selected = useStrategic((s) => s.selected);
  const battles = useStrategic((s) => s.battles);
  const info = useStrategic((s) => s.battleInfo);
  const ver = useUi((s) => s.dataVersion.military);
  useEffect(() => {
    void refreshStrategic();
    void act.conn.request(MsgType.SupplySettings, {}).then((r) => r.ok && setSupply(new Map(((r.payload as { fleets: FleetSupplyView[] }).fleets ?? []).map((x) => [x.fleetId, x]))));
  }, [ver]);
  const mine = fleets.filter((f) => f.relation === 'own' || f.relation === 'friendly');
  const others = fleets.filter((f) => f.relation !== 'own' && f.relation !== 'friendly');
  const now = Date.now();
  return (
    <section className="map-sec">
      <h3>舰队列表</h3>
      {groups.length > 0 && <label className="row">舰队群 <select value="" onChange={e=>{
        const group=groups.find(g=>g.id===Number(e.target.value));
        if(group) useStrategic.getState().set({selected:group.fleetIds.filter(id=>mine.some(f=>f.fleetId===id)),preview:null,pending:null,patrol:[]});
      }}><option value="">选中整组</option>{groups.map(g=><option key={g.id} value={g.id} disabled={!g.fleetIds.length}>{g.name}</option>)}</select></label>}
      {!mine.length && <div className="map-dim">还没有舰队：打开 NPC 军队窗口（Alt+U）雇佣。</div>}
      {mine.map((f) => (
        <div
          key={f.fleetId}
          className={`map-fleet${selected.includes(f.fleetId) ? ' sel' : ''}`}
          style={supply.get(f.fleetId) ? { borderLeft: `3px solid ${SUPPLY_COLOR[supply.get(f.fleetId)!.band] ?? '#9AA4B2'}` } : undefined}
          title={supply.get(f.fleetId) ? `补给 ${Math.round(supply.get(f.fleetId)!.supply * 100)}%${supply.get(f.fleetId)!.expedition ? '（远征）' : ''}` : undefined}
          onClick={(e) => selectFleet(f.fleetId, e.shiftKey || e.ctrlKey)}
          onDoubleClick={() => useMapUi.getState().set({ selected: f.systemId })}
        >
          <span className="dot" style={{ background: RELATION_COLOR[f.relation] }} />
          <span className="map-grow">
            #{f.fleetId} · {f.ships} 艘 · {STATUS[f.status]}
            {f.relation === 'friendly' && '（托管）'}
            {supply.get(f.fleetId) && ` · 补给 ${Math.round(supply.get(f.fleetId)!.supply * 100)}%`}
            {supply.get(f.fleetId)?.morale && supply.get(f.fleetId)!.morale !== 'normal' && (supply.get(f.fleetId)!.morale === 'low' ? ' · 士气低落' : ' · 士气崩溃')}
          </span>
          <span className="map-dim">
            {f.status === 'marching' && f.nextSystemId != null ? `→ ${sysName(f.nextSystemId)} ${f.nextArriveAt ? fmtEta(f.nextArriveAt) : ''}` : sysName(f.systemId)}
          </span>
        </div>
      ))}
      {others.length > 0 && <h3 style={{ marginTop: 8 }}>视野内外的其他舰队</h3>}
      {others.map((f) => {
        const npcFaction = npcFactionOfOwner(f.ownerId);
        const label = f.merchantFaction ? `${FACTION_NAME[f.merchantFaction]}商船队` : npcFaction ? `${FACTION_NAME[npcFaction]}军队` : f.ownerId < 0 ? `玩家势力 #${-f.ownerId}` : REL[f.relation];
        const intercept = f.merchantFaction && f.lastSeenAt == null && f.status === 'garrison' && map.systems[f.systemId]?.band !== 'high';
        return (
          <div key={f.fleetId} className="map-fleet other" onClick={() => useMapUi.getState().set({ selected: f.systemId })}>
            <span className="dot" style={{ background: RELATION_COLOR[f.relation], opacity: f.lastSeenAt ? 0.5 : 1 }} />
            <span className="map-grow">{label} · 约 {f.ships} 艘 · 兵力点 {f.strength}</span>
            <span className="map-dim">{f.lastSeenAt ? `${sysName(f.systemId)}（${agoText(f.lastSeenAt, now)}）` : sysName(f.systemId)}</span>
            {intercept && <button type="button" disabled={!selected.length} onClick={(e) => { e.stopPropagation(); void issue('attack', f.systemId, e.shiftKey, f.fleetId); }}>拦截</button>}
            {f.merchantFaction && f.lastSeenAt == null && f.relation !== 'hostile'
              && <button type="button" disabled={!selected.length} onClick={(event) => {
                event.stopPropagation();
                void act.req(MsgType.StrategicOrderSet, { fleetIds: selected, order: { kind: 'escort', targetFleetId: f.fleetId }, append: event.shiftKey });
              }}>护航</button>}
          </div>
        );
      })}
      {battles.length > 0 && <h3 style={{ marginTop: 8 }}>交战中</h3>}
      {battles.map((b) => {
        const p = info[b.battleId];
        return (
          <div key={b.battleId} className="map-fleet battle" onClick={() => useMapUi.getState().set({ selected: b.systemId })}>
            <span className="map-grow">⚔ {sysName(b.systemId)}</span>
            <span className="map-dim">
              {b.mode === 'realtime' ? '实时' : '数值结算'}
              {p ? ` · 第 ${p.round} 轮 · ${p.sides.map((s) => `${s.label} ${s.ships}`).join(' 对 ')}` : ''}
            </span>
          </div>
        );
      })}
    </section>
  );
}

/** 战略模式底部指令栏：点指令后在地图上点（或右键）目标星系；Shift 排入队列。 */
export function StrategicCommandBar() {
  const pending = useStrategic((s) => s.pending);
  const selected = useStrategic((s) => s.selected);
  const route = useStrategic((s) => s.route);
  const coord = useStrategic((s) => s.coord);
  const minutes = useStrategic((s) => s.coordMinutes);
  const patrol = useStrategic((s) => s.patrol);
  const set = useStrategic((s) => s.set);
  const click = (kind: StrategicOrderKind, needsTarget: boolean, e: React.MouseEvent) => {
    if (!selected.length) return useUi.getState().toast('先在舰队列表里选中舰队');
    if (kind === 'escort') return set({ pending: pending === kind ? null : kind, patrol: [] });
    if (!needsTarget) return void issue(kind, null, e.shiftKey);
    set({ pending: pending === kind ? null : kind, patrol: [] });
  };
  return (
    <div className="map-cmdbar">
      <div className="map-cmds">
        {STRATEGIC_COMMANDS.map((c) => (
          <button
            key={c.kind}
            className={pending === c.kind ? 'active' : ''}
            disabled={!c.enabled}
            title={c.hint ?? (c.needsTarget ? '点指令，再在地图上点目标星系（Shift 排入队列）' : 'Shift 排入队列')}
            onClick={(e) => click(c.kind, c.needsTarget, e)}
          >
            {c.label}
          </button>
        ))}
        <button disabled={!selected.length} onClick={() => void cancelOrders()} title="清空选中舰队的指令队列">
          取消指令
        </button>
      </div>
      <div className="map-cmdopts">
        <div className="map-seg">
          <button className={route === 'fastest' ? 'active' : ''} onClick={() => set({ route: 'fastest' })}>
            最快
          </button>
          <button className={route === 'safest' ? 'active' : ''} onClick={() => set({ route: 'safest' })}>
            最安全
          </button>
        </div>
        <label>
          <input type="checkbox" checked={coord} onChange={(e) => set({ coord: e.target.checked })} /> 协同到达
        </label>
        {coord && (
          <label>
            <input type="number" min={1} max={240} value={minutes} onChange={(e) => set({ coordMinutes: Math.max(1, Math.min(240, Math.floor(Number(e.target.value) || 1))) })} style={{ width: 52 }} /> 分钟后同时到达
          </label>
        )}
        {pending === 'escort' && <EscortPicker />}
        {pending && pending !== 'escort' && (
          <span className="map-dim">
            {pending === 'patrol' ? `巡逻点：${patrol.map(sysName).join(' → ') || '在地图上依次点星系'}` : '在地图上点目标星系（Shift 排入队列，Esc 取消）'}
          </span>
        )}
        {pending === 'patrol' && (
          <button disabled={patrol.length < 2} onClick={(e) => void issue('patrol', null, e.shiftKey)}>
            完成巡逻点
          </button>
        )}
        {!pending && <span className="map-dim">已选 {selected.length} 支舰队</span>}
      </div>
    </div>
  );
}

/** 有待定指令时，点地图上的星系：巡逻加点，其余直接下令。返回是否处理了这次点击。 */
export function handlePendingClick(systemId: number, shift: boolean): boolean {
  const st = useStrategic.getState();
  if (!st.pending) return false;
  if (st.pending === 'patrol') {
    if (st.patrol.length < 10 && st.patrol[st.patrol.length - 1] !== systemId) st.set({ patrol: [...st.patrol, systemId] });
    return true;
  }
  void issue(st.pending, systemId, shift);
  return true;
}

/** 右键菜单里的舰队指令（选中了舰队时出现）：显示第一支舰队到这里的路线和到达时间。 */
export function StrategicCtxItems({ systemId, planetId = null, close }: { systemId: number; planetId?: number | null; close: () => void }) {
  const selected = useStrategic((s) => s.selected);
  const preview = useStrategic((s) => s.preview);
  useEffect(() => {
    if (selected.length) void previewTo(systemId);
  }, [systemId, selected.length]);
  if (!selected.length) return null;
  const pv = preview?.systemId === systemId ? preview.result : null;
  const run = (kind: StrategicOrderKind) => (e: React.MouseEvent) => {
    close();
    void issue(kind, systemId, e.shiftKey);
  };
  return (
    <>
      <div className="title" style={{ marginTop: 4 }}>
        舰队（{selected.length} 支）{pv?.march
          ? ` · 常规舰 ${pv.march.gates.length} 段、旗舰 ${pv.march.capitals.length} 段，约 ${fmtEta(pv.eta)} 汇合`
          : pv ? ` · ${pv.hops} 跳，约 ${fmtEta(pv.eta)}` : ''}
      </div>
      <div className="item" onClick={run('move')}>
        移动到这里
      </div>
      <div className="item" onClick={run('attack')}>
        进攻这个星系
      </div>
      <div className="item" onClick={run('garrison')}>
        驻守这里
      </div>
      <div className="item" onClick={run('scout')}>
        侦察这里
      </div>
      {planetId != null && (
        <div
          className="item"
          onClick={(e) => {
            close();
            void issueSiege(planetId, e.shiftKey);
          }}
        >
          围攻这颗星球（Alt + 右键）
        </div>
      )}
      <div className="map-dim" style={{ padding: '2px 8px' }}>
        Shift + 点击 = 排入队列
      </div>
    </>
  );
}
