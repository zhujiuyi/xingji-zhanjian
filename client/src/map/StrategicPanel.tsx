import { useEffect, useState } from 'react';
import { useFleetGroups } from '../ui/military/FleetGroupsTab';
import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import { NPC_FACTION_CODE, NPC_FLEET_OWNER_BASE, type FleetSupplyView, type StrategicOrderKind } from '@xj/shared/military/types';
import type { WarView } from '@xj/shared/war/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../game/actions';
import { loadStarMap } from '@xj/shared/world/starMap';
import { openWindowIntent, useUi } from '../state/store';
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
const CMD_ICON: Record<StrategicOrderKind, string> = {
  move: '➔',
  attack: '⚔',
  siege: '🏰',
  garrison: '🛡',
  patrol: '↻',
  escort: '✈',
  follow: '⇢',
  retreat: '↩',
  scout: '◎',
};
const sysName = (id: number | null) => (id != null ? (map.systems[id]?.name ?? '') : '');
const fmtEta = (t: number) => {
  const s = Math.max(0, Math.round((t - Date.now()) / 1000));
  return s >= 60 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${s} 秒`;
};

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

/** 战略地图左侧舰队调度面板：战况置顶 + 舰队真名卡片 + 全选与状态筛选。 */
export function StrategicFleetList() {
  const fleets = useStrategic((s) => s.fleets);
  const groups = useFleetGroups();
  const [supply, setSupply] = useState<Map<number, FleetSupplyView>>(new Map());
  const [statusFilter, setStatusFilter] = useState<'all' | 'combat' | 'marching' | 'idle'>('all');
  const selected = useStrategic((s) => s.selected);
  const battles = useStrategic((s) => s.battles);
  const info = useStrategic((s) => s.battleInfo);
  const loc = useUi((s) => s.location);
  const ver = useUi((s) => s.dataVersion.military);

  useEffect(() => {
    void refreshStrategic();
    void act.conn.request(MsgType.SupplySettings, {}).then((r) => r.ok && setSupply(new Map(((r.payload as { fleets: FleetSupplyView[] }).fleets ?? []).map((x) => [x.fleetId, x]))));
  }, [ver]);

  const mine = fleets.filter((f) => f.relation === 'own' || f.relation === 'friendly');
  const shownMine = mine.filter((f) => {
    if (statusFilter === 'combat') return f.status === 'combat';
    if (statusFilter === 'marching') return f.status === 'marching' || f.status === 'retreating';
    if (statusFilter === 'idle') return f.status === 'docked' || f.status === 'garrison';
    return true;
  });
  const others = fleets.filter((f) => f.relation !== 'own' && f.relation !== 'friendly');
  const now = Date.now();

  const enterRealtimeBattle = async (systemId: number) => {
    const ui = useUi.getState();
    if (loc?.systemId !== systemId) {
      useMapUi.getState().set({ selected: systemId });
      ui.toast(`你当前不在「${sysName(systemId)}」，已定位该战区；本人抵达或驻站指挥终端可用时可接管实时指挥`, 'info');
      return;
    }
    if (loc.stationId != null) {
      if (loc.stationCommandAvailable) {
        const r = await act.setStationCommand(true);
        if (r.ok) ui.set({ windows: { ...ui.windows, map: null } });
      } else {
        ui.toast('本站未配备指挥终端，请离站后按 Tab 切入指挥视角', 'info');
      }
      return;
    }
    ui.set({ view: 'command', tactical: true, windows: { ...ui.windows, map: null } });
  };

  return (
    <section className="map-sec">
      {/* 正在交战的星系置顶高亮展示 */}
      {battles.length > 0 && (
        <div className="strat-battles-box">
          <div className="strat-subhead danger">⚔ 实时战况（{battles.length} 处交战）</div>
          {battles.map((b) => {
            const p = info[b.battleId];
            return (
              <div key={b.battleId} className="strat-battle-card" onClick={() => useMapUi.getState().set({ selected: b.systemId })}>
                <div className="strat-bc-top">
                  <b>⚔ {sysName(b.systemId)}</b>
                  <span className="strat-bc-mode">{b.mode === 'realtime' ? '3D 实时' : '自动结算'}</span>
                </div>
                {p && (
                  <div className="strat-bc-meta">
                    第 {p.round} 轮 · {p.sides.map((s) => `${s.label} ${s.ships}艘`).join(' vs ')}
                  </div>
                )}
                {loc?.systemId === b.systemId && (
                  <button
                    type="button"
                    className="strat-takeover-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      void enterRealtimeBattle(b.systemId);
                    }}
                  >
                    ⚔ 接管实时指挥
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="strat-head-row">
        <h3>我方舰队 ({mine.length})</h3>
        <div className="strat-head-btns">
          <button
            type="button"
            disabled={!shownMine.length}
            onClick={() => useStrategic.getState().set({ selected: shownMine.map((f) => f.fleetId) })}
            title="选中当前列表全部我方舰队"
          >
            全选
          </button>
          <button
            type="button"
            onClick={() => openWindowIntent('military', { tab: mine.length ? 'fleets' : 'hire' })}
            title="打开 NPC 军队与船坞募兵窗口"
          >
            军队管理
          </button>
        </div>
      </div>

      {mine.length > 0 && (
        <div className="strat-filter-bar">
          {(['all', 'combat', 'marching', 'idle'] as const).map((k) => (
            <button key={k} type="button" className={statusFilter === k ? 'active' : ''} onClick={() => setStatusFilter(k)}>
              {k === 'all' ? '全部' : k === 'combat' ? '交战' : k === 'marching' ? '行军' : '待命'}
            </button>
          ))}
        </div>
      )}

      {groups.length > 0 && (
        <label className="row" style={{ margin: '4px 0' }}>
          <span className="map-dim">舰队群</span>
          <select
            style={{ flex: 1 }}
            value=""
            onChange={(e) => {
              const group = groups.find((g) => g.id === Number(e.target.value));
              if (group) useStrategic.getState().set({ selected: group.fleetIds.filter((id) => mine.some((f) => f.fleetId === id)), preview: null, pending: null, patrol: [] });
            }}
          >
            <option value="">一键选中整组…</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id} disabled={!g.fleetIds.length}>
                {g.name}（{g.fleetIds.length} 支）
              </option>
            ))}
          </select>
        </label>
      )}

      {!mine.length && (
        <div className="strat-empty">
          还没有舰队。
          <button type="button" onClick={() => openWindowIntent('military', { tab: 'hire' })}>
            前往船坞募兵
          </button>
        </div>
      )}

      <div className="strat-fleet-cards">
        {shownMine.map((f) => {
          const sup = supply.get(f.fleetId);
          const supPct = sup ? Math.round(sup.supply * 100) : null;
          const isSel = selected.includes(f.fleetId);
          return (
            <div
              key={f.fleetId}
              className={`strat-fc${isSel ? ' sel' : ''} st-${f.status}`}
              style={sup ? { borderLeftColor: SUPPLY_COLOR[sup.band] ?? '#9AA4B2' } : undefined}
              title="单击选中 · Shift/Ctrl 多选 · 双击星图定位"
              onClick={(e) => selectFleet(f.fleetId, e.shiftKey || e.ctrlKey)}
              onDoubleClick={() => useMapUi.getState().set({ selected: f.systemId })}
            >
              <div className="strat-fc-r1">
                <span className="dot" style={{ background: RELATION_COLOR[f.relation] }} />
                <b className="strat-fc-name">{f.name ?? `舰队 #${f.fleetId}`}</b>
                {f.relation === 'friendly' && <span className="strat-tag">托管</span>}
                <span className={`strat-st st-${f.status}`}>{STATUS[f.status]}</span>
              </div>
              <div className="strat-fc-r2">
                <span className="mono">{f.ships} 艘 · 战力 {f.strength}</span>
                <span className="map-dim">
                  {f.status === 'marching' && f.nextSystemId != null ? `➔ ${sysName(f.nextSystemId)} ${f.nextArriveAt ? fmtEta(f.nextArriveAt) : ''}` : sysName(f.systemId)}
                </span>
              </div>
              {supPct != null && (
                <div className="strat-fc-r3">
                  <div className="strat-sup-track">
                    <div style={{ width: `${supPct}%`, background: SUPPLY_COLOR[sup!.band] ?? '#4fd1ff' }} />
                  </div>
                  <span className="mono map-dim">补给 {supPct}%</span>
                  {sup?.morale && sup.morale !== 'normal' && (
                    <span className="strat-morale">{sup.morale === 'low' ? '士气低' : '崩溃'}</span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {others.length > 0 && <h3 style={{ marginTop: 10 }}>探测到的其他舰队 ({others.length})</h3>}
      {others.map((f) => {
        const npcFaction = npcFactionOfOwner(f.ownerId);
        const label = f.merchantFaction
          ? `${FACTION_NAME[f.merchantFaction]}商船队`
          : npcFaction
            ? `${FACTION_NAME[npcFaction]}军队`
            : f.name ?? (f.ownerId < 0 ? `玩家势力 #${-f.ownerId}` : REL[f.relation]);
        const intercept = f.merchantFaction && f.lastSeenAt == null && f.status === 'garrison' && map.systems[f.systemId]?.band !== 'high';
        return (
          <div key={f.fleetId} className="map-fleet other" onClick={() => useMapUi.getState().set({ selected: f.systemId })}>
            <span className="dot" style={{ background: RELATION_COLOR[f.relation], opacity: f.lastSeenAt ? 0.5 : 1 }} />
            <span className="map-grow">
              {label} · 约 {f.ships} 艘
            </span>
            <span className="map-dim">{f.lastSeenAt ? `${sysName(f.systemId)}（${agoText(f.lastSeenAt, now)}）` : sysName(f.systemId)}</span>
            {intercept && (
              <button
                type="button"
                disabled={!selected.length}
                onClick={(e) => {
                  e.stopPropagation();
                  void issue('attack', f.systemId, e.shiftKey, f.fleetId);
                }}
              >
                拦截
              </button>
            )}
            {f.merchantFaction && f.lastSeenAt == null && f.relation !== 'hostile' && (
              <button
                type="button"
                disabled={!selected.length}
                onClick={(event) => {
                  event.stopPropagation();
                  void act.req(MsgType.StrategicOrderSet, { fleetIds: selected, order: { kind: 'escort', targetFleetId: f.fleetId }, append: event.shiftKey });
                }}
              >
                护航
              </button>
            )}
          </div>
        );
      })}
    </section>
  );
}

/** 战略模式底部指令栏：高亮引导当前模式，支持左键点星系下令或直接右键星系快捷调度。 */
export function StrategicCommandBar() {
  const pending = useStrategic((s) => s.pending);
  const selected = useStrategic((s) => s.selected);
  const route = useStrategic((s) => s.route);
  const coord = useStrategic((s) => s.coord);
  const minutes = useStrategic((s) => s.coordMinutes);
  const patrol = useStrategic((s) => s.patrol);
  const set = useStrategic((s) => s.set);

  const click = (kind: StrategicOrderKind, needsTarget: boolean, e: React.MouseEvent) => {
    if (!selected.length) return useUi.getState().toast('先在左侧舰队列表选中舰队（或点「全选」）');
    if (kind === 'escort') return set({ pending: pending === kind ? null : kind, patrol: [] });
    if (!needsTarget) return void issue(kind, null, e.shiftKey);
    set({ pending: pending === kind ? null : kind, patrol: [] });
  };

  const pendingMeta = STRATEGIC_COMMANDS.find((c) => c.kind === pending);

  return (
    <div className="map-cmdbar strat-cmdbar">
      {pending && pending !== 'escort' && (
        <div className="strat-pending-banner">
          <span>
            {CMD_ICON[pending]} <b>{pendingMeta?.label}模式</b>：
            {pending === 'patrol'
              ? `依次点击星系设巡逻路线（已选：${patrol.map(sysName).join(' → ') || '未选'}）`
              : '请直接点击星图上的目标星系下达指令（按住 Shift 追加队列 · Esc 取消）'}
          </span>
          <div className="row" style={{ margin: 0, gap: 6 }}>
            {pending === 'patrol' && (
              <button type="button" className="primary" disabled={patrol.length < 2} onClick={(e) => void issue('patrol', null, e.shiftKey)}>
                确认巡逻路线 ({patrol.length})
              </button>
            )}
            <button type="button" onClick={() => set({ pending: null, patrol: [] })}>取消</button>
          </div>
        </div>
      )}

      <div className="map-cmds">
        {STRATEGIC_COMMANDS.map((c) => (
          <button
            key={c.kind}
            className={`${pending === c.kind ? 'active' : ''}${c.kind === 'attack' ? ' strat-atk' : ''}`}
            disabled={!c.enabled}
            title={c.hint ?? (c.needsTarget ? '点选后在星图点击目标星系（Shift 排队）' : '立即生效（Shift 排队）')}
            onClick={(e) => click(c.kind, c.needsTarget, e)}
          >
            {CMD_ICON[c.kind]} {c.label}
          </button>
        ))}
        <button disabled={!selected.length} onClick={() => void cancelOrders()} title="清空选中舰队的指令队列">
          ✕ 取消指令
        </button>
      </div>

      <div className="map-cmdopts">
        <span className="strat-sel-pill">已选 <b className="mono">{selected.length}</b> 支舰队</span>
        <div className="map-seg">
          <button className={route === 'fastest' ? 'active' : ''} onClick={() => set({ route: 'fastest' })}>
            最快路线
          </button>
          <button className={route === 'safest' ? 'active' : ''} onClick={() => set({ route: 'safest' })}>
            最安全路线
          </button>
        </div>
        <label>
          <input type="checkbox" checked={coord} onChange={(e) => set({ coord: e.target.checked })} /> 协同总攻
        </label>
        {coord && (
          <label>
            <input
              type="number"
              min={1}
              max={240}
              value={minutes}
              onChange={(e) => set({ coordMinutes: Math.max(1, Math.min(240, Math.floor(Number(e.target.value) || 1))) })}
              style={{ width: 52 }}
            />{' '}
            分钟后同时抵达
          </label>
        )}
        {pending === 'escort' && <EscortPicker />}
        {!pending && <span className="map-dim">提示：选中舰队后可直接右键任意星系快捷出征</span>}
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
        调度舰队（{selected.length} 支）
        {pv?.march
          ? ` · 常规 ${pv.march.gates.length} 段 / 旗舰 ${pv.march.capitals.length} 段，约 ${fmtEta(pv.eta)} 汇合`
          : pv
            ? ` · ${pv.hops} 跳，约 ${fmtEta(pv.eta)}`
            : ''}
      </div>
      <div className="item" onClick={run('move')}>
        ➔ 移动到这里
      </div>
      <div className="item" onClick={run('attack')}>
        ⚔ 进攻这个星系
      </div>
      <div className="item" onClick={run('garrison')}>
        🛡 驻守这里
      </div>
      <div className="item" onClick={run('scout')}>
        ◎ 侦察这里
      </div>
      {planetId != null && (
        <div
          className="item"
          onClick={(e) => {
            close();
            void issueSiege(planetId, e.shiftKey);
          }}
        >
          🏰 围攻这颗星球（Alt + 右键）
        </div>
      )}
      <div className="map-dim" style={{ padding: '2px 8px' }}>
        Shift + 点击 = 排入行军队列
      </div>
    </>
  );
}
