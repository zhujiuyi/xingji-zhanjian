import { useLayoutEffect, useRef, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { MsgType } from '@xj/shared/protocol/messages';
import { dist, len } from '@xj/shared/math/vec3';
import type { LayerHp } from '@xj/shared/formulas/combat';
import { renderPos } from '../net/prediction';
import * as act from '../game/actions';
import { moduleKeyLabel, moduleRows } from '../input/keybinds';
import { bindingLabel, bindingOf, eventInitOf } from '../input/bindings';
import { openWindowIntent, useUi } from '../state/store';
import { world } from '../state/world';
import { iconUrl } from '../scene/assets';
import { STANDING_COLOR } from '../scene/overlay';
import { formatDistance, overviewRows, type OverviewTab } from './overviewRows';
import { flightStateText } from './shellLogic';
import { asteroidKind, asteroidMenu, asteroidOre, formatReserve, harvestHoldBar, mineCheck, RESOURCE_ACTION, type AsteroidMenuEntry } from './mining';
import { holdRestrictionText } from './inventory/holdLabels';
import type { MoveCmd } from '@xj/shared/protocol/messages';
import { isStationType } from '@xj/shared/formulas/structure';
import { structureTypeLabel } from './structure/structureLogic';
import { StructureMenu, StructureSelectedInfo } from './structure/StructureMenu';
import { dockAtStructure, installStructureUpdates } from './structure/structureState';
import { activateWreckTools, openWreckPanel } from './WreckPanel';
import { openTacticalSystems, TacticalSystemsPanel } from './TacticalSystemsPanel';
import { securityMarkLabel } from './security/SecurityControls';

/** 当前移动指令目标的名字。 */
function cmdTargetName(cmd: MoveCmd): string | null {
  const id = 'target' in cmd ? cmd.target : cmd.kind === 'jump' ? cmd.gate : cmd.kind === 'dock' ? cmd.station : null;
  return id == null ? null : (world.entities.get(id)?.snap.name ?? null);
}
import { Window } from './Window';

const pack = loadConfigPack();
// M5：建筑推送（StructureUpdate）与实体快照记名在启动时就接上
installStructureUpdates();
const CELESTIAL_NAME: Record<string, string> = { star: '恒星', planet: '行星', stargate: '星门', asteroidBelt: '小行星带', station: '空间站' };
const DEPOSIT_TYPE = { ore: '小行星', ice: '冰山', gas: '气云' };
const RESOURCE_LABEL = { ore: '矿种', ice: '冰块', gas: '气体' };
const ORBIT_PRESETS = [500, 1_000, 2_500, 5_000, 10_000, 20_000, 30_000, 50_000];
const KEEP_PRESETS = [1_000, 2_500, 5_000, 10_000, 20_000, 30_000, 50_000];
const WARP_PRESETS = [0, 10_000, 20_000, 30_000, 50_000, 70_000, 100_000];

export function typeName(id: number): string {
  const e = world.entities.get(id);
  if (!e) return '';
  const s = e.snap;
  if (s.kind === 'celestial') return CELESTIAL_NAME[s.celestial ?? ''] ?? '天体';
  if (s.kind === 'beacon') {
    if (s.typeKey === 'world_rift_portal') return '裂隙通道';
    if (s.typeKey === 'interdictionField') return '跃迁扰断场';
    return s.typeKey === 'threat_spoils' ? '战利品' : '异常空间';
  }
  if (s.kind === 'asteroid') return DEPOSIT_TYPE[asteroidKind(s, pack)];
  if (s.kind === 'wreck') return s.wreck?.salvageable ? '舰船残骸' : '货柜';
  if (s.kind === 'structure') return pack.npcs[s.typeKey] ? '原住威胁建筑' : structureTypeLabel(s, pack);
  return pack.names[s.typeKey] ?? s.typeKey;
}

const km = (m: number) => (m >= 1000 ? `${m / 1000} km` : `${m} m`);

/** 总览图标：舰船用模型图标，小行星用矿石图标（物品/<icon>）。 */
function overviewIcon(s: { kind: string; visual: string; ore?: string; typeKey: string }): string | null {
  if (s.kind === 'ship') return iconUrl(s.visual);
  if (s.kind === 'asteroid') {
    const ore = s.ore ?? s.typeKey;
    return iconUrl(`物品/${pack.items[ore]?.icon ?? ore}`);
  }
  // 玩家建筑：素材/图标/建筑/<model>_<势力中文名>（缺图时显示符号）
  if (s.kind === 'structure') return iconUrl(`建筑/${s.visual}`) ?? iconUrl(s.visual);
  return null;
}

/** 开采（3.7）：选中资源点后激活匹配且空闲的采集器。 */
export async function mineAsteroid(id: number): Promise<void> {
  const ui = useUi.getState();
  const e = world.entities.get(id);
  if (!e) return;
  const chk = mineCheck(ui.shipState, e.snap, pack, ui.skillLevels);
  if (chk.disabled) {
    ui.toast(chk.disabled);
    return;
  }
  await act.conn.request(MsgType.SetActiveTarget, { target: id });
  const replies = await Promise.all(chk.slots.map((slot) => act.conn.request(MsgType.ModuleActivate, { slot, target: id })));
  const bad = replies.find((r) => !r.ok);
  if (bad) act.showError(bad);
}

/** 总览（3.2）：页签、按距离排序；单击选中、Ctrl + 单击锁定、双击接近。 */
export function Overview() {
  useUi((s) => s.tick);
  const selectedId = useUi((s) => s.selectedId);
  const shipState = useUi((s) => s.shipState);
  const locks = shipState?.locks ?? [];
  const [tab, setTab] = useState<OverviewTab>('general');
  const me = world.me();
  const myPos = me ? renderPos(me.pred) : null;
  const rows = overviewRows(
    [...world.entities.values()].map((e) => ({
      snap: e.snap,
      pos: e.snap.kind === 'ship' || e.snap.kind === 'wreck' ? renderPos(e.pred) : e.snap.motion.pos,
      vel: e.pred.vel,
      typeName: typeName(e.snap.id),
      icon: overviewIcon(e.snap),
    })),
    world.myShipId,
    myPos,
    tab,
  ).slice(0, 300);
  const pending = useUi((s) => s.pending);
  const click = (id: number, e: React.MouseEvent) => {
    const ui = useUi.getState();
    if (pending) {
      act.runPending(pending, id);
      return;
    }
    if (e.ctrlKey && e.shiftKey) void act.unlock(id);
    else if (e.ctrlKey) void act.lock(id);
    else {
      ui.set({ selectedId: id });
      if (locks.some((l) => l.targetId === id && l.progress >= 1)) void act.setActiveTarget(id);
    }
  };
  return (
    <Window id="overview" title="总览" def={{ x: -12, y: 300, w: 420, h: 420 }}>
      <div className="tabs">
        <button className={tab === 'general' ? 'active' : ''} onClick={() => setTab('general')}>
          综合
        </button>
        <button className={tab === 'combat' ? 'active' : ''} onClick={() => setTab('combat')}>
          战斗
        </button>
        <button className={tab === 'mining' ? 'active' : ''} onClick={() => setTab('mining')}>
          采矿
        </button>
      </div>
      <table className="grid">
        <thead>
          <tr>
            <th style={{ width: 24 }} />
            <th>距离</th>
            <th>名称</th>
            {tab === 'mining' ? (
              <th>储量</th>
            ) : (
              <>
                <th>类型</th>
                <th>速度</th>
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
              const owner = world.entities.get(r.id)?.snap.owner;
              const security = owner == null ? null : securityMarkLabel(shipState?.securityMarks?.[owner]);
            const locked = locks.some((l) => l.targetId === r.id);
            return (
              <tr
                key={r.id}
                className={r.id === selectedId ? 'sel' : ''}
                onClick={(e) => click(r.id, e)}
                onDoubleClick={() => void act.approach(r.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  useUi.getState().set({ contextMenu: { x: e.clientX, y: e.clientY, entityId: r.id } });
                }}
              >
                <td>
                  {r.icon ? (
                    <img src={r.icon} width={16} height={16} style={{ verticalAlign: 'middle' }} />
                  ) : (
                    <span style={{ color: r.kind === 'ship' ? STANDING_COLOR[r.standing] : '#9AA4B2' }}>{r.kind === 'ship' ? '▲' : r.kind === 'structure' ? '■' : '●'}</span>
                  )}
                </td>
                <td className="mono">{formatDistance(r.distance)}</td>
                <td style={{ color: r.kind === 'ship' ? STANDING_COLOR[r.standing] : undefined }}>
                  {locked ? '◎ ' : ''}
                  {r.name}
                  {security && <span className={`security-mark ${security === '罪犯' ? 'security-criminal' : 'security-suspect'}`}>{security}</span>}
                </td>
                {tab === 'mining' ? (
                  <td className="mono">{formatReserve(r.remaining)}</td>
                ) : (
                  <>
                    <td>{r.type}</td>
                    <td className="mono">{r.kind === 'ship' ? `${Math.round(r.speed)} m/s` : ''}</td>
                  </>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </Window>
  );
}

function HpBars({ hp, max }: { hp?: LayerHp; max?: LayerHp }) {
  if (!hp || !max) return null;
  const row = (v: number, m: number, color: string) => (
    <div style={{ height: 4, background: '#2a313b', marginTop: 2 }}>
      <div style={{ width: `${(100 * v) / Math.max(1, m)}%`, height: '100%', background: color }} />
    </div>
  );
  return (
    <div>
      {row(hp.shield, max.shield, 'var(--shield)')}
      {row(hp.armor, max.armor, 'var(--armor)')}
      {row(hp.structure, max.structure, 'var(--structure)')}
    </div>
  );
}

/** 选中项面板（3.3）：接近、环绕、保持距离、对准、跃迁、锁定；距离下拉框。 */
export function SelectedItem() {
  useUi((s) => s.tick);
  const id = useUi((s) => s.selectedId);
  const { orbitRange, keepRange, warpLanding, set } = useUi();
  const e = id != null ? world.entities.get(id) : undefined;
  const me = world.me();
  const d =
    e && me
      ? dist(renderPos(me.pred), e.snap.kind === 'ship' || e.snap.kind === 'wreck' ? renderPos(e.pred) : e.snap.motion.pos) - (e.snap.kind === 'celestial' || e.snap.kind === 'asteroid' || e.snap.kind === 'structure' ? e.snap.radius : 0)
      : 0;
  const resource = e?.snap.kind === 'asteroid' ? { key: asteroidOre(e.snap), kind: asteroidKind(e.snap, pack) } : null;
  return (
    <Window id="selected" title="选中项" def={{ x: -12, y: 120, w: 420, h: 170 }}>
      {!e ? (
        <div style={{ padding: 8, color: 'var(--text3)' }}>未选中对象</div>
      ) : (
        <div className="selitem">
          <div>
            <span style={{ fontSize: 14 }}>{e.snap.name}</span>
            <span style={{ color: 'var(--text2)', marginLeft: 8 }}>{typeName(e.snap.id)}</span>
            <span className="mono" style={{ float: 'right' }}>
              {formatDistance(Math.max(0, d))}
            </span>
          </div>
          {(e.snap.kind === 'ship' || e.snap.kind === 'structure') && <HpBars hp={e.hp ?? e.snap.hp} max={e.snap.hpMax ?? e.hpMax} />}
          {e.snap.kind === 'structure' && !pack.npcs[e.snap.typeKey] && <StructureSelectedInfo id={e.snap.id} />}
          {resource && (
            <div style={{ color: 'var(--text2)' }}>
              {RESOURCE_LABEL[resource.kind]} {pack.names[resource.key] ?? resource.key} · 储量 <span className="mono">{formatReserve(e.snap.remaining)}</span> 单位 · 每单位 {pack.items[resource.key]?.volume ?? '?'} m³ · 直径{' '}
              {formatDistance(e.snap.radius * 2)}
            </div>
          )}
          <div className="btns">
            <button onClick={() => void act.approach(e.snap.id)}>接近 Q</button>
            <button onClick={() => void act.orbit(e.snap.id)}>环绕 W</button>
            <select value={orbitRange} onChange={(ev) => set({ orbitRange: Number(ev.target.value) })}>
              {ORBIT_PRESETS.map((v) => (
                <option key={v} value={v}>
                  {km(v)}
                </option>
              ))}
            </select>
            <button onClick={() => void act.keepRange(e.snap.id)}>保持 E</button>
            <select value={keepRange} onChange={(ev) => set({ keepRange: Number(ev.target.value) })}>
              {KEEP_PRESETS.map((v) => (
                <option key={v} value={v}>
                  {km(v)}
                </option>
              ))}
            </select>
            <button onClick={() => void act.align(e.snap.id)}>对准 A</button>
            <button onClick={() => void act.warpTo(e.snap.id)}>跃迁 S</button>
            <select value={warpLanding} onChange={(ev) => set({ warpLanding: Number(ev.target.value) })}>
              {WARP_PRESETS.map((v) => (
                <option key={v} value={v}>
                  {v === 0 ? '0 km' : km(v)}
                </option>
              ))}
            </select>
            {(e.snap.kind === 'ship' || e.snap.kind === 'asteroid' || e.snap.kind === 'structure' || e.snap.kind === 'wreck') && <button onClick={() => void act.lock(e.snap.id)}>锁定 R</button>}
            {resource && <button onClick={() => void mineAsteroid(e.snap.id)}>{RESOURCE_ACTION[resource.kind]}</button>}
            {e.snap.kind === 'wreck' && <button onClick={() => openWreckPanel(e.snap.id)}>打开货物</button>}
            {e.snap.wreck?.salvageable && <button onClick={() => void activateWreckTools(e.snap.id, 'salvager')}>打捞</button>}
          </div>
        </div>
      )}
    </Window>
  );
}

/** 舰船 HUD（3.5）：三层血量环、能量、速度条、飞行状态、模块栏。 */
export function ShipHud() {
  useUi((s) => s.tick);
  const st = useUi((s) => s.shipState);
  const me = world.me();
  if (!st || !me) return null;
  const speed = len(me.pred.vel);
  const ring = (r: number, frac: number, color: string) => {
    const c = 2 * Math.PI * r;
    return (
      <>
        <circle cx={90} cy={90} r={r} fill="none" stroke="#2a313b" strokeWidth={7} />
        <circle
          cx={90}
          cy={90}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth={7}
          strokeDasharray={`${c * Math.max(0, Math.min(1, frac))} ${c}`}
          transform="rotate(-90 90 90)"
        />
      </>
    );
  };
  const rows = moduleRows();
  const state = me.pred.motion.state;
  const autopilot = st.autopilot;
  const now = world.serverNow();
  const modBtn = (slot: number, key: string) => {
    const m = st.modules.find((x) => x.slot === slot);
    if (!m) return null;
    const frac = m.active && m.cycleTime > 0 ? Math.min(1, Math.max(0, (now - m.cycleStart) / m.cycleTime)) : 0;
    const c = 2 * Math.PI * 21;
    return (
      <div
        key={slot}
        className={`mod ${m.active ? 'on' : ''} ${m.stopping ? 'stopping' : ''}`}
        title={pack.names[m.key]}
        onClick={() => pack.modules[m.key]?.family === 'phaseBlink' ? openTacticalSystems() : act.toggleModule(slot)}
      >
        <svg width={48} height={48}>
          {m.active && (
            <circle cx={24} cy={24} r={21} fill="none" stroke={m.stopping ? '#5b6472' : '#30a46c'} strokeWidth={2} strokeDasharray={`${c * frac} ${c}`} transform="rotate(-90 24 24)" />
          )}
        </svg>
        {(pack.names[m.key] ?? m.key).replace(/^(小型|中型)/, '')}
        <span className="key">{key}</span>
      </div>
    );
  };
  return (
    <div className="hud">
      <div>
        <div className="hud-core">
          <svg width={180} height={180}>
            {ring(80, st.hp.shield / st.hpMax.shield, 'var(--shield)')}
            {ring(70, st.hp.armor / st.hpMax.armor, 'var(--armor)')}
            {ring(60, st.hp.structure / st.hpMax.structure, 'var(--structure)')}
            {ring(48, st.energy / st.energyMax, '#f5d90a')}
            <text x={90} y={86} textAnchor="middle" fill="#e6eaf0" fontSize={13}>
              {Math.round(speed)} m/s
            </text>
            <text x={90} y={104} textAnchor="middle" fill="#9aa4b2" fontSize={11}>
              能量 {Math.round(st.energy)}
            </text>
          </svg>
        </div>
        <div className="hud-state">{flightStateText(state, me.pred.motion.cmd, cmdTargetName(me.pred.motion.cmd), autopilot)}</div>
      </div>
      <div className="speed">
        {(['ore', 'ice', 'gas'] as const).map((kind) => {
          const hold = harvestHoldBar(st.holds, kind);
          if (!hold) return null;
          return (
            <div key={kind} title={holdRestrictionText(`${kind}Only`)} style={{ width: 360, marginBottom: 6 }}>
              <div className="mono" style={{ fontSize: 11, color: hold.warn ? hold.color : 'var(--text2)', textAlign: 'left' }}>
                {hold.text}
                {hold.warn ? (hold.frac >= 1 ? ' · 已满' : ' · 将满') : ''}
              </div>
              <div style={{ height: 6, background: '#2a313b', borderRadius: 2 }}>
                <div style={{ width: `${hold.frac * 100}%`, height: '100%', background: hold.color, borderRadius: 2 }} />
              </div>
            </div>
          );
        })}
        <div className="rack">
          {rows.weapon.map((s, i) => modBtn(s, moduleKeyLabel('weapon', i + 1)))}
        </div>
        <div className="rack" style={{ marginTop: 14 }}>
          {rows.active.map((s, i) => modBtn(s, moduleKeyLabel('active', i + 1)))}
        </div>
        <div
          className="speed-bar"
          style={{ marginTop: 16 }}
          title="点击设定速度上限；滚轮 ±10%"
          onClick={(e) => {
            const r = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
            void act.setSpeed(Math.round(((e.clientX - r.left) / r.width) * 10) / 10);
          }}
          onWheel={(e) => void act.setSpeed(Math.max(0, Math.min(1, st.speedFrac + (e.deltaY < 0 ? 0.1 : -0.1))))}
        >
          <div className="speed-fill" style={{ width: `${st.speedFrac * 100}%` }} />
          <div className="speed-cur" style={{ left: `${Math.min(100, (speed / Math.max(1, st.maxSpeed)) * 100)}%` }} />
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button onClick={() => void act.stop()}>停船 X</button>
          <TacticalSystemsPanel key={st.shipId} ship={st} />
          <span className="mono" style={{ color: 'var(--text2)', lineHeight: '28px' }}>
            上限 {Math.round(st.speedFrac * 100)}% · 最大 {Math.round(st.maxSpeed)} m/s
          </span>
        </div>
      </div>
    </div>
  );
}

/** 锁定目标栏（3.6）：单击切换当前目标，右键解锁。 */
export function LockedTargets() {
  useUi((s) => s.tick);
  const st = useUi((s) => s.shipState);
  if (!st || !st.locks.length) return null;
  return (
    <div className="locks">
      {st.locks.map((l) => {
        const e = world.entities.get(l.targetId);
        return (
          <div
            key={l.targetId}
            className={`lock ${st.activeTarget === l.targetId ? 'active' : ''}`}
            onClick={() => l.progress >= 1 && void act.setActiveTarget(l.targetId)}
            onContextMenu={(ev) => {
              ev.preventDefault();
              void act.unlock(l.targetId);
            }}
          >
            <div style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{e?.snap.name ?? '?'}</div>
            {l.progress < 1 ? (
              <div style={{ color: 'var(--warn)' }}>锁定中 {Math.round(l.progress * 100)}%</div>
            ) : (
              <div className="bars">
                {e?.hp && e.hpMax &&
                  (['shield', 'armor', 'structure'] as const).map((k) => (
                    <div key={k}>
                      <span style={{ width: `${(100 * e.hp![k]) / e.hpMax![k]}%`, background: `var(--${k})` }} />
                    </div>
                  ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** 星系信息栏（3.4，左上）。 */
export function SystemInfo() {
  useUi((s) => s.tick);
  const st = useUi((s) => s.shipState);
  const fps = useUi((s) => s.fps);
  const frameMs = useUi((s) => s.frameMs);
  return (
    <div className="sysinfo">
      <div className="name">{world.systemName}</div>
      <div style={{ color: 'var(--ok)' }}>高安 1.0 · 玄穹帝国</div>
      <div className="mono">钱包 {(st?.wallet ?? 0).toLocaleString()} 币</div>
      <div className="mono" style={{ color: 'var(--text3)' }}>
        {fps} 帧/秒 · 每帧 {frameMs} ms
      </div>
    </div>
  );
}

/** 舰队快捷栏（2.4）：集火我的目标（G）、跟随我（Shift + G）、全体撤退（二次确认）。 */
export function FleetQuickBar() {
  useUi((s) => s.tick);
  const squads = useUi((s) => s.squadrons).filter((q) => q.owner != null && q.owner === world.myCharId);
  const [confirm, setConfirm] = useState(false);
  if (!squads.length) return null;
  const ORDER: Record<string, string> = { idle: '待命', follow: '跟随', attack: '攻击', moveTo: '移动', retreat: '撤退' };
  return (
    <div className="quickbar">
      <div style={{ color: 'var(--text2)' }}>本星系可指挥的舰队</div>
      {squads.map((q) => (
        <div key={q.id} className="row" style={{ justifyContent: 'space-between' }}>
          <span>
            {q.name} × {q.shipIds.length}
          </span>
          <span style={{ color: 'var(--text2)' }}>{ORDER[q.order.kind]}</span>
        </div>
      ))}
      <div className="row">
        <button onClick={() => void act.quickOrder('focusMyTarget')}>集火 {bindingLabel('fleet.focusMyTarget')}</button>
        <button onClick={() => void act.quickOrder('followMe')}>跟随我 {bindingLabel('fleet.followMe')}</button>
        {confirm ? (
          <button
            style={{ borderColor: 'var(--danger)' }}
            onClick={() => {
              setConfirm(false);
              void act.quickOrder('retreat');
            }}
          >
            确认撤退
          </button>
        ) : (
          <button onClick={() => setConfirm(true)}>撤退</button>
        )}
      </div>
    </div>
  );
}

/** 有停靠功能的玩家建筑（空间站类，M5） */
const isDockableStructure = (typeKey: string): boolean => {
  const t = pack.structureTypes[typeKey];
  return !!t && isStationType(t);
};

/** 右键菜单（3.7）：列出对对象可执行的操作。 */
export function ContextMenu() {
  const m = useUi((s) => s.contextMenu);
  const menuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!m || !el) return;
    const place = () => {
      el.style.left = `${Math.max(0, Math.min(m.x, window.innerWidth - el.offsetWidth))}px`;
      el.style.top = `${Math.max(0, Math.min(m.y, window.innerHeight - el.offsetHeight))}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    window.addEventListener('resize', place);
    return () => { observer.disconnect(); window.removeEventListener('resize', place); };
  }, [m]);
  if (!m) return null;
  const close = () => useUi.getState().set({ contextMenu: null });
  const e = m.entityId != null ? world.entities.get(m.entityId) : undefined;
  const item = (label: string, fn: () => void, hint = '') => (
    <div
      key={label}
      className="item"
      onClick={() => {
        fn();
        close();
      }}
    >
      <span>{label}</span>
      <span className="sub">{hint}</span>
    </div>
  );
  return (
    <div ref={menuRef} className="ctxmenu" style={{ maxHeight: '100vh', overflowY: 'auto', boxSizing: 'border-box' }} onPointerDown={(ev) => ev.stopPropagation()}>
      {e?.snap.kind === 'asteroid' ? (
        <AsteroidMenu id={e.snap.id} name={e.snap.name} close={close} />
      ) : e?.snap.kind === 'structure' && !pack.npcs[e.snap.typeKey] ? (
        <StructureMenu id={e.snap.id} close={close} />
      ) : e ? (
        <>
          <div className="title">{e.snap.name}</div>
          {e.snap.typeKey === 'threat_spoils' && item('查看战利品', () => openWindowIntent('pve', { tab: 'threat' }))}
          {e.snap.kind === 'wreck' && item('打开货物', () => openWreckPanel(e.snap.id))}
          {e.snap.wreck?.salvageable && item('打捞', () => void activateWreckTools(e.snap.id, 'salvager'))}
          {e.snap.kind === 'wreck' && item('牵引', () => void activateWreckTools(e.snap.id, 'tractorBeam'))}
          {item('接近', () => void act.approach(e.snap.id), bindingLabel('flight.approach'))}
          {ORBIT_PRESETS.filter((v) => v >= 1000 && v <= 30_000).map((v) => item(`环绕 ${km(v)}`, () => void act.orbit(e.snap.id, v)))}
          {item('保持距离 10 km', () => void act.keepRange(e.snap.id, 10_000), bindingLabel('flight.keepRange'))}
          {item('对准', () => void act.align(e.snap.id), bindingLabel('flight.align'))}
          {WARP_PRESETS.slice(0, 4).map((v) => item(`跃迁至 ${v === 0 ? '0 km' : km(v)}`, () => void act.warpTo(e.snap.id, v), v === 0 ? bindingLabel('flight.warp') : ''))}
          {(e.snap.kind === 'ship' || e.snap.kind === 'structure' || e.snap.kind === 'wreck') && item('锁定', () => void act.lock(e.snap.id), 'Ctrl+左键')}
          {(e.snap.kind === 'ship' || e.snap.kind === 'structure' || e.snap.kind === 'wreck') && item('解锁', () => void act.unlock(e.snap.id))}
          {e.snap.celestial === 'station' && item('停靠', () => void act.dock(e.snap.id), bindingLabel('flight.dock'))}
          {e.snap.celestial === 'stargate' && item('跳跃', () => void act.jumpGate(e.snap.id), bindingLabel('flight.dock'))}
          {e.snap.celestial === 'station' && e.snap.staticId != null && item('设为目的地', () => void act.setDestination(e.snap.staticId!))}
          {e.snap.celestial === 'stargate' && e.snap.gateDest && item(`设为目的地（${e.snap.gateDest.name}）`, () => void act.setDestination(e.snap.gateDest!.systemId))}
          {item('选中', () => useUi.getState().set({ selectedId: e.snap.id }))}
        </>
      ) : (
        <>
          <div className="title">太空</div>
          {item('停船', () => void act.stop(), bindingLabel('flight.stop'))}
          {[...world.entities.values()]
            .filter((x) => x.snap.celestial === 'station')
            .map((x) => item(`停靠 ▸ ${x.snap.name}`, () => void act.dock(x.snap.id)))}
          {[...world.entities.values()]
            .filter((x) => x.snap.kind === 'structure' && x.snap.structure && isDockableStructure(x.snap.structure.typeKey))
            .map((x) => item(`停靠 ▸ ${x.snap.name}`, () => void dockAtStructure(x.snap.id)))}
          {useUi.getState().route.destination != null &&
            item(useUi.getState().route.autopilot ? '自动驾驶 关' : '自动驾驶 开', () => void act.toggleAutopilot(!useUi.getState().route.autopilot), bindingLabel('flight.autopilot'))}
          {item('进入指挥视角', enterCommandView, bindingLabel('global.commandView'))}
        </>
      )}
    </div>
  );
}

/** 小行星的右键菜单（3.7）：接近、环绕 ▸、锁定 / 解锁、开采、查看信息。 */
function AsteroidMenu({ id, name, close }: { id: number; name: string; close: () => void }) {
  useUi((s) => s.tick);
  const st = useUi((s) => s.shipState);
  const skillLevels = useUi((s) => s.skillLevels);
  const [open, setOpen] = useState(false);
  const e = world.entities.get(id);
  if (!e) return null;
  const run = (x: AsteroidMenuEntry, radius?: number) => {
    switch (x.action) {
      case 'approach':
        void act.approach(id);
        break;
      case 'orbit':
        void act.orbit(id, radius);
        break;
      case 'lock':
        void act.lock(id);
        break;
      case 'unlock':
        void act.unlock(id);
        break;
      case 'mine':
        void mineAsteroid(id);
        break;
      case 'info':
        useUi.getState().set({ selectedId: id });
        break;
    }
    close();
  };
  return (
    <>
      <div className="title">{name}</div>
      {asteroidMenu(e.snap, st, pack, skillLevels).map((x) =>
        x.sub ? (
          <div key={x.label}>
            <div className="item" onClick={() => setOpen(!open)}>
              <span>{x.label}</span>
              <span className="sub">{x.hint}</span>
            </div>
            {open &&
              x.sub.map((r) => (
                <div key={r} className="item" style={{ paddingLeft: 22 }} onClick={() => run(x, r)}>
                  <span>环绕 {km(r)}</span>
                </div>
              ))}
          </div>
        ) : (
          <div
            key={x.label}
            className="item"
            title={x.disabled ?? undefined}
            style={x.disabled ? { color: 'var(--text3)', cursor: 'default' } : undefined}
            onClick={() => !x.disabled && run(x)}
          >
            <span>{x.label}</span>
            <span className="sub">{x.disabled ?? x.hint ?? ''}</span>
          </div>
        ),
      )}
    </>
  );
}

export function Toasts() {
  const toasts = useUi((s) => s.toasts);
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          {t.text}
        </div>
      ))}
    </div>
  );
}

export function Notifications() {
  const notes = useUi((s) => s.notifications);
  return (
    <div className="notes">
      {notes.map((n) => (
        <div key={n.id} className={`note ${n.level}`}>
          {n.text}
        </div>
      ))}
    </div>
  );
}

export function PendingIndicator() {
  const p = useUi((s) => s.pending);
  if (!p) return null;
  const T: Record<string, string> = { approach: '接近', orbit: '环绕', keepRange: '保持距离', align: '对准', warp: '跃迁', dock: '停靠/跳跃' };
  return <div className="pending">{T[p]}：点击对象</div>;
}

/** 右键菜单“进入指挥视角”：模拟按下当前绑定的视角切换键（未绑定时用 Tab）。 */
function enterCommandView(): void {
  window.dispatchEvent(new KeyboardEvent('keydown', eventInitOf(bindingOf('global.commandView')) ?? { code: 'Tab' }));
}
