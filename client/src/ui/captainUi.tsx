import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { MsgType } from '@xj/shared/protocol/messages';
import { dist, len } from '@xj/shared/math/vec3';
import { AU, WARP_MIN_DISTANCE } from '@xj/shared/formulas/motion';
import { defaultFlightAction, warpStatus } from '../game/flightDisplay';
import { editRack,groupFor,rackLayout,reorderRack } from '../game/moduleRack';
import { InfoDialog, ItemIcon } from './inventory/widgets';
import { showSources } from './acquisition/state';
import type { FittedSlots } from '@xj/shared/formulas/fitting';
import { isBookmarkSource } from '@xj/shared/world/bookmark';
import type { LayerHp } from '@xj/shared/formulas/combat';
import { renderPos } from '../net/prediction';
import * as act from '../game/actions';
import { HEAT_MAX, overloadEffect, type HeatRack } from '@xj/shared/combatSystems/heat';
import { markPendingUsed, moduleKeyLabel, moduleRows } from '../input/keybinds';
import { bindingLabel, bindingOf, eventInitOf } from '../input/bindings';
import { openWindowIntent, useUi } from '../state/store';
import { world } from '../state/world';
import { iconUrl } from '../scene/assets';
import { STANDING_COLOR } from '../scene/overlay';
import { formatDistance, overviewRows, type OverviewRow } from './overviewRows';
import { OverviewTable } from './OverviewTable';
import { useDesktop } from '../state/desktop';
import { usePlayerGroup } from '../game/playerGroups';
import { useCombatAlerts } from '../audio/combatAlerts';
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
import { UiIcon, type UiIconName } from './icons';
import { squadRoleMeta } from '../command/feedback';

/** 当前移动指令目标的名字。 */
function cmdTargetName(cmd: MoveCmd): string | null {
  if ('bookmark' in cmd) return useUi.getState().bookmarks.find((b) => b.id === cmd.bookmark.id)?.name ?? '书签';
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
const kmShort = (m: number) => (m === 0 ? '0k' : m >= 1000 ? `${m / 1000}k` : `${m}m`);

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
  const systemId = useUi((s) => s.location?.systemId);
  const bookmarks = useUi((s) => s.bookmarks);
  const pending = useUi((s) => s.pending);
  const group = usePlayerGroup((s) => s.group);
  const presets = useDesktop((s) => s.prefs.overview);
  const beginner = useDesktop((s) => s.prefs.beginner);
  const beginnerTabs=presets.tabs.filter(t=>['general','combat','navigation'].includes(t.mode));
  const tabs=beginner&&beginnerTabs.length?beginnerTabs:presets.tabs;
  const [selectedTab, setTab] = useState('general');
  const filter = tabs.find((tab) => tab.id === selectedTab) ?? tabs[0];
  const me = world.me();
  const rows = overviewRows(
    [...world.entities.values()].map((e) => ({
      snap: e.snap, pos: e.snap.kind === 'ship' || e.snap.kind === 'wreck' ? renderPos(e.pred) : e.snap.motion.pos,
      vel: e.pred.vel, typeName: typeName(e.snap.id), icon: overviewIcon(e.snap),
    })), world.myShipId, me ? renderPos(me.pred) : null, filter.mode,
    bookmarks.filter((b) => b.systemId === systemId),
    new Set((group?.members ?? []).flatMap((m) => m.shipId == null ? [] : [m.shipId])),
  );
  const click = (row: OverviewRow, event: React.MouseEvent) => {
    const ui = useUi.getState();
    if (row.kind === 'bookmark') {
      if (pending) {
        markPendingUsed();
        if (pending === 'align') void act.alignBookmark(row.id);
        if (pending === 'warp') void act.warpBookmark(row.id);
      } else ui.set({ selectedId:null, selectedBookmarkId:row.id });
      return;
    }
    if (pending) act.runPending(pending,row.id);
    else if (event.ctrlKey && event.shiftKey) void act.unlock(row.id);
    else if (event.ctrlKey) void act.lock(row.id);
    else {
      ui.set({ selectedId:row.id, selectedBookmarkId:null });
      if (ui.shipState?.locks.some((l) => l.targetId === row.id && l.progress >= 1)) void act.setActiveTarget(row.id);
    }
  };
  const availableHeight=window.innerHeight/useDesktop.getState().prefs.scale;
  return <Window id="overview" title="总览" def={{x:-14,y:160,w:372,h:Math.max(180,Math.min(480,availableHeight-414))}}>
    <div className="tabs">{tabs.map((tab) => <button key={tab.id} className={tab.id===filter.id?'active':''} onClick={()=>setTab(tab.id)}>{tab.name}</button>)}</div>
    <OverviewTable rows={rows} filter={filter} onClick={click} onDoubleClick={(row)=>{
      if(row.kind==='bookmark') void (row.distance>=WARP_MIN_DISTANCE?act.warpBookmark(row.id,0):act.alignBookmark(row.id));
      else {
        const action=defaultFlightAction(row.id);
        if(action==='warp')void act.warpTo(row.id,0);
        else if(action==='approach')void act.approach(row.id);
      }
    }} onMenu={(row,e)=>{
      e.preventDefault();
      useUi.getState().set({contextMenu:{x:e.clientX,y:e.clientY,entityId:row.kind==='bookmark'?null:row.id,...(row.kind==='bookmark'?{bookmarkId:row.id}:{})}});
    }}/>
  </Window>;
}

function HpBars({ hp, max }: { hp?: LayerHp; max?: LayerHp }) {
  if (!hp || !max) return null;
  const pct = (v: number, m: number) => Math.max(0, Math.min(100, Math.round((100 * v) / Math.max(1, m))));
  const s = pct(hp.shield, max.shield);
  const a = pct(hp.armor, max.armor);
  const st = pct(hp.structure, max.structure);
  return (
    <div className="sel-hp-grid mono">
      <div className="sel-hp-cell">
        <div className="sel-hp-lbl"><span style={{ color: 'var(--shield)' }}>护盾</span><span>{s}%</span></div>
        <div className="sel-hp-track"><div style={{ width: `${s}%`, background: 'var(--shield)' }} /></div>
      </div>
      <div className="sel-hp-cell">
        <div className="sel-hp-lbl"><span style={{ color: 'var(--armor)' }}>装甲</span><span>{a}%</span></div>
        <div className="sel-hp-track"><div style={{ width: `${a}%`, background: 'var(--armor)' }} /></div>
      </div>
      <div className="sel-hp-cell">
        <div className="sel-hp-lbl"><span style={{ color: 'var(--structure)' }}>结构</span><span>{st}%</span></div>
        <div className="sel-hp-track"><div style={{ width: `${st}%`, background: 'var(--structure)' }} /></div>
      </div>
    </div>
  );
}

/** 选中项面板（3.3）：EVE 风格战术图标栏，右键或点击角标切换环绕/保持/跃迁默认距离，消灭表单下拉框。 */
export function SelectedItem() {
  const [inspect, setInspect] = useState(false);
  const [presetMenu, setPresetMenu] = useState<'orbit' | 'keep' | 'warp' | null>(null);
  useUi((s) => s.tick);
  const id = useUi((s) => s.selectedId);
  const bookmark = useUi((s) => s.bookmarks.find((b) => b.id === s.selectedBookmarkId));
  const { orbitRange, keepRange, warpLanding, set } = useUi();
  const e = id != null ? world.entities.get(id) : undefined;
  const me = world.me();
  const d =
    e && me
      ? dist(renderPos(me.pred), e.snap.kind === 'ship' || e.snap.kind === 'wreck' ? renderPos(e.pred) : e.snap.motion.pos) - (e.snap.kind === 'celestial' || e.snap.kind === 'asteroid' || e.snap.kind === 'structure' ? e.snap.radius : 0)
      : 0;
  const resource = e?.snap.kind === 'asteroid' ? { key: asteroidOre(e.snap), kind: asteroidKind(e.snap, pack) } : null;

  const tile = (
    key: string,
    icon: UiIconName,
    label: string,
    title: string,
    onClick: () => void,
    opts?: { badge?: string; onBadge?: () => void; accent?: boolean },
  ) => (
    <div key={key} className="sel-tile-wrap">
      <button
        type="button"
        className={`sel-tile${opts?.accent ? ' accent' : ''}`}
        title={title}
        onClick={() => {
          setPresetMenu(null);
          onClick();
        }}
        onContextMenu={
          opts?.onBadge
            ? (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                opts.onBadge!();
              }
            : undefined
        }
      >
        <UiIcon name={icon} size={15} />
        <span className="sel-tile-lbl">{label}</span>
      </button>
      {opts?.badge && opts.onBadge && (
        <button
          type="button"
          className="sel-tile-dist"
          title={`修改${label}默认距离（当前 ${opts.badge}）`}
          onClick={(ev) => {
            ev.stopPropagation();
            opts.onBadge!();
          }}
        >
          {opts.badge}
        </button>
      )}
    </div>
  );

  const presetRow =
    presetMenu && (
      <div className="sel-preset-bar">
        <span className="sel-preset-title">
          {presetMenu === 'orbit' ? '默认环绕距离' : presetMenu === 'keep' ? '默认保持距离' : '默认跃迁落点'}
        </span>
        <div className="sel-preset-chips">
          {(presetMenu === 'orbit' ? ORBIT_PRESETS : presetMenu === 'keep' ? KEEP_PRESETS : WARP_PRESETS).map((v) => {
            const cur = presetMenu === 'orbit' ? orbitRange : presetMenu === 'keep' ? keepRange : warpLanding;
            return (
              <button
                key={v}
                type="button"
                className={cur === v ? 'active' : ''}
                onClick={() => {
                  if (presetMenu === 'orbit') set({ orbitRange: v });
                  else if (presetMenu === 'keep') set({ keepRange: v });
                  else set({ warpLanding: v });
                  setPresetMenu(null);
                }}
              >
                {v === 0 ? '0 km' : km(v)}
              </button>
            );
          })}
        </div>
      </div>
    );

  return (
    <Window id="selected" title="选中项" def={{ x: -14, y: 12, w: 372, h: 142 }}>
      {e && inspect && (
        <InfoDialog
          typeKey={e.snap.typeKey}
          title={e.snap.name}
          extra={[
            ['类型', typeName(e.snap.id)],
            ['距离', formatDistance(Math.max(0, d))],
          ]}
          onClose={() => setInspect(false)}
        />
      )}
      {bookmark ? (
        <div className="selitem">
          <div className="sel-head">
            <span className="sel-name">{bookmark.name}</span>
            <span className="sel-type">空间书签</span>
          </div>
          <div className="sel-actions">
            {tile('align', 'align', '对准', `对准（${bindingLabel('flight.align')}）`, () => void act.alignBookmark(bookmark.id))}
            {tile('warp', 'warp', '跃迁', `跃迁至 ${warpLanding === 0 ? '0 km' : km(warpLanding)}（${bindingLabel('flight.warp')} · 右键改距离）`, () => void act.warpBookmark(bookmark.id), {
              badge: kmShort(warpLanding),
              onBadge: () => setPresetMenu((m) => (m === 'warp' ? null : 'warp')),
              accent: true,
            })}
          </div>
          {presetRow}
        </div>
      ) : !e ? (
        <div className="sel-empty">点击太空目标或总览条目以显示战术操作</div>
      ) : (
        <div className="selitem">
          <div className="sel-head">
            <span className="sel-name" title={e.snap.name}>{e.snap.name}</span>
            <span className="sel-type">{typeName(e.snap.id)}</span>
            <span className="sel-dist mono">{formatDistance(Math.max(0, d))}</span>
          </div>
          {(e.snap.kind === 'ship' || e.snap.kind === 'structure') && <HpBars hp={e.hp ?? e.snap.hp} max={e.snap.hpMax ?? e.hpMax} />}
          {e.snap.kind === 'structure' && !pack.npcs[e.snap.typeKey] && <StructureSelectedInfo id={e.snap.id} />}
          {resource && (
            <div className="sel-resource">
              {RESOURCE_LABEL[resource.kind]} {pack.names[resource.key] ?? resource.key} · 储量 <span className="mono">{formatReserve(e.snap.remaining)}</span> · {pack.items[resource.key]?.volume ?? '?'} m³ · 直径 {formatDistance(e.snap.radius * 2)}
            </div>
          )}
          <div className="sel-actions">
            {tile('approach', 'approach', '接近', '接近（Q）', () => void act.approach(e.snap.id))}
            {tile('orbit', 'orbit', '环绕', `环绕 ${km(orbitRange)}（W · 右键或点角标改距离）`, () => void act.orbit(e.snap.id), {
              badge: kmShort(orbitRange),
              onBadge: () => setPresetMenu((m) => (m === 'orbit' ? null : 'orbit')),
            })}
            {tile('keep', 'keepRange', '保持', `保持距离 ${km(keepRange)}（E · 右键或点角标改距离）`, () => void act.keepRange(e.snap.id), {
              badge: kmShort(keepRange),
              onBadge: () => setPresetMenu((m) => (m === 'keep' ? null : 'keep')),
            })}
            {tile('align', 'align', '对准', '对准（A）', () => void act.align(e.snap.id))}
            {tile('warp', 'warp', '跃迁', `跃迁至 ${warpLanding === 0 ? '0 km' : km(warpLanding)}（S · 右键或点角标改距离）`, () => void act.warpTo(e.snap.id), {
              badge: kmShort(warpLanding),
              onBadge: () => setPresetMenu((m) => (m === 'warp' ? null : 'warp')),
            })}
            {e.snap.kind === 'celestial' && e.snap.celestial === 'station' &&
              tile('dock', 'dock', '停靠', `停靠空间站（${bindingLabel('flight.dock')}）`, () => void act.dock(e.snap.id), { accent: true })}
            {e.snap.kind === 'structure' && e.snap.structure && isDockableStructure(e.snap.structure.typeKey) &&
              tile('dock-s', 'dock', '停靠', `停靠建筑（${bindingLabel('flight.dock')}）`, () => void dockAtStructure(e.snap.id), { accent: true })}
            {(e.snap.kind === 'ship' || e.snap.kind === 'asteroid' || e.snap.kind === 'structure' || e.snap.kind === 'wreck') &&
              tile('lock', 'lock', '锁定', '锁定目标（R）', () => void act.lock(e.snap.id))}
            {resource && tile('mine', 'mine', RESOURCE_ACTION[resource.kind], `${RESOURCE_ACTION[resource.kind]}资源`, () => void mineAsteroid(e.snap.id), { accent: true })}
            {e.snap.kind === 'wreck' && tile('wreck', 'inventory', '货物', '打开残骸/货柜货物', () => openWreckPanel(e.snap.id))}
            {e.snap.wreck?.salvageable && tile('salvage', 'repair', '打捞', '启动打捞器', () => void activateWreckTools(e.snap.id, 'salvager'))}
            {isBookmarkSource(e.snap.kind) && tile('bm', 'bookmarks', '书签', '保存当前坐标书签', () => void act.saveBookmark(e.snap.id))}
            {tile('info', 'info', '信息', '查看详细信息', () => setInspect(true))}
          </div>
          {presetRow}
        </div>
      )}
    </Window>
  );
}

/** 舰船 HUD（3.5）：三层血量环、能量、速度条、飞行状态、模块栏。 */
/** 受击告警（《操作与界面设计》3.x 警报、7.1）：自身受到伤害时屏幕边缘红色闪一次（8 秒内连续受击不重复），结构低于 50% 时持续红色脉冲。 */
export function DamageAlert() {
  const st = useUi((s) => s.shipState);
  const reduced = useDesktop((s) => !!s.prefs.reducedMotion);
  const last = useRef<{ shipId: number; total: number; hitAt: number } | null>(null);
  const [flash, setFlash] = useState(0);
  const total = st ? st.hp.shield + st.hp.armor + st.hp.structure : 0;
  useEffect(() => {
    if (!st) { last.current = null; return; }
    const prev = last.current;
    const now = Date.now();
    if (prev && prev.shipId === st.shipId && total < prev.total - 0.5) {
      if (now - prev.hitAt > DAMAGE_FLASH_QUIET_MS) setFlash(now);
      last.current = { shipId: st.shipId, total, hitAt: now };
    } else last.current = { shipId: st.shipId, total, hitAt: prev?.shipId === st.shipId ? prev.hitAt : 0 };
  }, [st?.shipId, total]);
  if (!st) return null;
  const low = st.hp.structure < st.hpMax.structure * 0.5;
  if (!low && !flash) return null;
  return <div key={flash} aria-hidden className={`edge-alert${low ? ' low' : ' flash'}${reduced ? ' still' : ''}`}
    onAnimationEnd={() => { if (!low) setFlash(0); }} />;
}
const DAMAGE_FLASH_QUIET_MS = 8_000;

/** 战斗实时告警与电子战状态芯片条（M9a：被锁定数、敌舰接近、禁跃迁、隐身、低血量等）。 */
function HudAlertStrip({
  st,
  now,
  shdPct,
  armPct,
  strPct,
}: {
  st: NonNullable<ReturnType<typeof useUi.getState>['shipState']>;
  now: number;
  shdPct: number;
  armPct: number;
  strPct: number;
}) {
  const { enemyAlertUntil, enemyAlertName } = useCombatAlerts();
  const badges: { key: string; text: string; tone: 'danger' | 'warn' | 'info' }[] = [];

  if ((st.lockedByCount ?? 0) > 0) {
    badges.push({ key: 'lockedBy', text: `⚠ 被 ${st.lockedByCount} 艘敌舰锁定`, tone: 'danger' });
  }
  if (enemyAlertUntil > Date.now()) {
    badges.push({ key: 'enemyNear', text: `敌情接近${enemyAlertName ? ' · ' + enemyAlertName : ''}`, tone: 'danger' });
  }
  if (st.tactical?.warpBlocked) {
    badges.push({ key: 'warpBlocked', text: '禁跃迁干扰', tone: 'danger' });
  }
  if (strPct < 50) {
    badges.push({ key: 'lowHull', text: `结构危急 ${strPct}%`, tone: 'danger' });
  } else if (armPct < 35 && shdPct < 10) {
    badges.push({ key: 'lowArmor', text: `装甲告警 ${armPct}%`, tone: 'warn' });
  } else if (shdPct < 30 && st.combatTimerUntil != null) {
    badges.push({ key: 'lowShield', text: `护盾偏低 ${shdPct}%`, tone: 'warn' });
  }
  if (st.tactical?.cloaked) {
    badges.push({ key: 'cloaked', text: '隐身力场', tone: 'info' });
  }
  if ((st.tactical?.overShield ?? 0) > 0) {
    badges.push({ key: 'overShield', text: `超载护盾 +${Math.round(st.tactical!.overShield)}`, tone: 'info' });
  }
  if (st.tactical?.siegeStance) {
    const modeMap = { deploying: '攻城展开中', deployed: '攻城模式', retracting: '收起攻城' } as const;
    badges.push({ key: 'siege', text: modeMap[st.tactical.siegeStance.mode], tone: 'warn' });
  }
  if (st.combatTimerUntil != null && st.combatTimerUntil > now) {
    badges.push({ key: 'combat', text: `交战 ${Math.ceil(st.combatTimerUntil - now)}s`, tone: 'warn' });
  }
  if (!badges.length) return null;
  return (
    <div className="hud-alert-strip" role="status">
      {badges.map((b) => (
        <span key={b.key} className={`hud-alert-chip ${b.tone}`}>
          {b.text}
        </span>
      ))}
    </div>
  );
}

/** Flight state contains actionable modules only. The passive bank is informational. */
function PassiveRack({ shipId, count, inspect }: { shipId:number; count:number; inspect:(key:string)=>void }) {
  const version=useUi(s=>s.dataVersion.fittings);
  const offline=useUi(s=>s.shipState?.offlineSlots);
  const [items,setItems]=useState<FittedSlots['passive']|null>(null);
  useEffect(()=>{
    let current=true;
    void act.conn.request(MsgType.FittingsQuery).then(r=>{
      if(current && r.ok)setItems((r.payload as {slots:FittedSlots|null}).slots?.passive??[]);
    });
    return ()=>{current=false};
  },[shipId,version]);
  return <div className="rack passive-bank" aria-label="被动模块">
    {Array.from({length:8},(_,index)=>{
      const k=items?.[index];
      const off=offline?.some(s=>s.kind==='passive' && s.index===index);
      return k ? <button key={index} className={'mod passive'+(off?' offline':'')} onClick={()=>inspect(k)}
        title={(pack.names[k]??k)+(off?' · 已离线':' · 被动生效')+' · 查看信息'}><ItemIcon typeKey={k} size={36}/></button>
        : <span key={index} className={'rack-port'+(index>=count?' unused':'')} title={index<count?(items?'被动空槽':'读取中…'):'舰型无此槽位'}/>;
    })}
  </div>;
}

export function ShipHud({status}: {status?: React.ReactNode}) {
  useUi((s) => s.tick);
  const st = useUi((s) => s.shipState);
  const pending = act.useFlightPending(s=>s.command);
  const beginner = useDesktop(s=>s.prefs.beginner);
  const draggedSpeed = useRef<number|null>(null);
  const [menuSlot,setMenuSlot]=useState<number|null>(null),[infoModule,setInfoModule]=useState<string|null>(null);
  useDesktop(s=>s.prefs.racks);
  const me = world.me();
  if (!st || !me) return null;
  const speed = len(me.pred.vel);
  /** 顶部 230° 马蹄形护盾/装甲/结构弧条（EVE 标志性三层半弧仪表），底部开口留给速度与状态。 */
  const topArc = (r: number, frac: number, color: string, width = 6, track = 'rgba(79, 128, 168, 0.2)') => {
    const c = 2 * Math.PI * r;
    const span = c * (230 / 360);
    const clamped = Math.max(0, Math.min(1, frac));
    return (
      <>
        <circle
          cx={92}
          cy={92}
          r={r}
          fill="none"
          stroke={track}
          strokeWidth={width}
          strokeDasharray={`${span} ${c}`}
          transform="rotate(155 92 92)"
        />
        <circle
          cx={92}
          cy={92}
          r={r}
          fill="none"
          stroke={color}
          strokeOpacity={0.22}
          strokeWidth={width + 4}
          strokeDasharray={`${span * clamped} ${c}`}
          transform="rotate(155 92 92)"
        />
        <circle
          cx={92}
          cy={92}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth={width}
          strokeDasharray={`${span * clamped} ${c}`}
          transform="rotate(155 92 92)"
        />
      </>
    );
  };
  const capRing = (r: number, frac: number) => {
    const c = 2 * Math.PI * r;
    const clamped = Math.max(0, Math.min(1, frac));
    return (
      <>
        <circle cx={92} cy={92} r={r} fill="none" stroke="rgba(240, 168, 48, 0.14)" strokeWidth={6} />
        <circle
          cx={92}
          cy={92}
          r={r}
          fill="none"
          stroke="#f0a830"
          strokeOpacity={0.22}
          strokeWidth={10}
          strokeDasharray={`${c * clamped} ${c}`}
          transform="rotate(-90 92 92)"
        />
        <circle
          cx={92}
          cy={92}
          r={r}
          fill="none"
          stroke="#f0a830"
          strokeWidth={6}
          strokeDasharray={`${c * clamped} ${c}`}
          transform="rotate(-90 92 92)"
        />
        <circle cx={92} cy={92} r={r} fill="none" stroke="rgba(5, 9, 15, 0.88)" strokeWidth={7} strokeDasharray="2 7.5" />
      </>
    );
  };
  const rows = moduleRows();
  const rack=rackLayout(st.shipId),menuMod=st.modules.find(m=>m.slot===menuSlot);
  const state = me.pred.motion.state;
  const autopilot = st.autopilot;
  const now = world.serverNow();
  const warp = warpStatus(now);
  const heatMeter = (rack: HeatRack, label: string) => {
    const heat = st.rackHeat?.[rack] ?? 0;
    return <div className="rack-heat" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={HEAT_MAX} aria-valuenow={Math.round(heat)} title={`${label} ${Math.round(heat)}%`}><span style={{ width: `${heat}%` }} /></div>;
  };
  const modBtn = (slot: number, key: string) => {
    const m = st.modules.find((x) => x.slot === slot);
    if (!m) return null;
    const frac = m.active && m.cycleTime > 0 ? Math.min(1, Math.max(0, (now - m.cycleStart) / m.cycleTime)) : 0;
    const c = 2 * Math.PI * 23;
    const type = pack.modules[m.key];
    const mayOverload = !!type && overloadEffect(type) != null;
    const damage = m.heatDamage ?? 0;
    const burned = damage >= HEAT_MAX;
    const offline = m.online === false;
    const repairing = m.heatRepairAt != null;
    const superCooling = (m.superReadyAt ?? 0) > now;
    const groupSize=groupFor(slot).length;
    const title = [pack.names[m.key] ?? m.key, key,m.range?'射程 '+formatDistance(m.range.maximum):'',type?.damage?'基础伤害 '+Object.values(type.damage).reduce((a,b)=>a+b,0):'',
      type?.energyCost?'能耗 '+type.energyCost:'',m.cycleTime?'循环 '+m.cycleTime+' 秒':'',burned ? '已烧毁' : damage > 0 ? `热损伤 ${Math.round(damage)}%` : '',
      offline ? '已离线，可在装配窗上线' : '',
      repairing ? '正在修复' : damage > 0 && !m.active ? '右键用维修膏修复' : '',
      superCooling ? `冷却 ${Math.ceil(m.superReadyAt! - now)} 秒` : '',
      mayOverload && !burned && !repairing ? 'Shift + 左键切换超载' : ''].filter(Boolean).join(' · ');
    return (
      <button
        type="button"
        key={slot}
        className={`mod ${m.active ? 'on' : ''} ${m.stopping ? 'stopping' : ''} ${m.overloaded ? 'overloaded' : m.overloadRequested ? 'overload-pending' : ''} ${burned ? 'burned' : ''} ${repairing ? 'repairing' : ''} ${offline ? 'offline' : ''}`}
        title={title}
        aria-label={title}
        draggable
        onDragStart={e=>e.dataTransfer.setData('application/x-xj-rack',String(slot))}
        onDragOver={e=>{if(e.dataTransfer.types.includes('application/x-xj-rack'))e.preventDefault();}}
        onDrop={e=>{const value=e.dataTransfer.getData('application/x-xj-rack');if(value!==''){e.preventDefault();reorderRack(st,Number(value),slot);}}}
        onPointerEnter={()=>{world.hoveredModuleSlot=slot;}}
        onPointerLeave={()=>{world.hoveredModuleSlot=null;}}
        onClick={(event) => {
          if (burned || repairing) return;
          if (event.shiftKey) {
            if (mayOverload) act.toggleOverload(slot);
          } else if (type?.family === 'phaseBlink') openTacticalSystems();
          else act.toggleModule(slot);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setMenuSlot(slot);
        }}
      >
        <svg width={52} height={52} viewBox="0 0 52 52">
          {m.active && (
            <circle cx={26} cy={26} r={23} fill="none" stroke={m.stopping ? '#5b6472' : '#2ee59d'} strokeWidth={2.2} strokeDasharray={`${c * frac} ${c}`} transform="rotate(-90 26 26)" />
          )}
          {damage > 0 && <circle cx="26" cy="26" r="20" fill="none"
            stroke={burned?'#894437':'#ff8045'} strokeWidth="2.4" strokeDasharray={`${Math.PI*40*Math.min(1,damage/HEAT_MAX)} 126`} transform="rotate(-90 26 26)"/>}
        </svg>
        {repairing ? `${Math.max(0, Math.ceil(m.heatRepairAt! - now))} 秒`
          : superCooling ? `${Math.ceil(m.superReadyAt! - now)} 秒` : <ItemIcon typeKey={m.key} size={38}/>}
        {beginner&&<span className="key">{key}</span>}
        {groupSize>1&&<sup>×{groupSize}</sup>}
      </button>
    );
  };
  const weaponButtons = rows.weapon.map((s, i) => modBtn(s, moduleKeyLabel('weapon', i + 1))).filter(Boolean);
  const activeButtons = rows.active.map((s, i) => modBtn(s, moduleKeyLabel('active', i + 1))).filter(Boolean);
  const banks = pack.ships[me.snap.typeKey]?.slots;
  const ports = (kind:'weapon'|'active',buttons:typeof weaponButtons) => {
    const fitted=st.modules.filter(m=>pack.modules[m.key]?.slotType===kind).length;
    const available=Math.max(0,(banks?.[kind]??fitted)-fitted);
    return <div className="rack">{buttons}
      {Array.from({length:Math.max(0,8-buttons.length)},(_,i)=>
        <span key={'port'+i} className={'rack-port'+(i>=available?' unused':'')}
          title={i<available?'空槽':'无可用槽位'}/>)}
    </div>;
  };
  const shdPct = Math.round((100 * st.hp.shield) / Math.max(1, st.hpMax.shield));
  const armPct = Math.round((100 * st.hp.armor) / Math.max(1, st.hpMax.armor));
  const strPct = Math.round((100 * st.hp.structure) / Math.max(1, st.hpMax.structure));
  const activeCmd = pending?.shipId === st.shipId ? pending.cmd : me.pred.motion.cmd;
  const cmdTargetId = 'target' in activeCmd ? activeCmd.target : activeCmd.kind === 'jump' ? activeCmd.gate : activeCmd.kind === 'dock' ? activeCmd.station : null;
  const cmdTargetEnt = cmdTargetId != null ? world.entities.get(cmdTargetId) : undefined;
  const cmdTargetDist =
    cmdTargetEnt != null
      ? Math.max(
          0,
          dist(
            renderPos(me.pred),
            cmdTargetEnt.snap.kind === 'ship' || cmdTargetEnt.snap.kind === 'wreck' ? renderPos(cmdTargetEnt.pred) : cmdTargetEnt.snap.motion.pos,
          ) - (cmdTargetEnt.snap.kind === 'celestial' || cmdTargetEnt.snap.kind === 'asteroid' || cmdTargetEnt.snap.kind === 'structure' ? cmdTargetEnt.snap.radius : 0),
        )
      : null;
  const isWarping = state === 'warping' || state === 'warpPrep';
  const prep = warp && 'percent' in warp ? warp.percent : null;
  const flight = warp && 'stage' in warp ? warp : null;
  const progress = flight ? flight.progress * 100 : prep ?? 0;

  return (
    <div className="hud">
      {infoModule&&<InfoDialog typeKey={infoModule} onClose={()=>setInfoModule(null)}/>}
      {menuMod&&<div className="rack-options" onPointerLeave={()=>setMenuSlot(null)}>
        <strong>{pack.names[menuMod.key]??menuMod.key}</strong>
        <button onClick={()=>{showSources(menuMod.key);setMenuSlot(null);}}>获取</button>
        <button onClick={()=>{setInfoModule(menuMod.key);setMenuSlot(null);}}>查看信息</button>
        {pack.modules[menuMod.key]?.slotType==='weapon'&&<button onClick={()=>{
          const split=rack.split.includes(menuMod.key)?rack.split.filter(k=>k!==menuMod.key):[...rack.split,menuMod.key];
          void editRack(st,{split});setMenuSlot(null);
        }}>{rack.split.includes(menuMod.key)?'合并同型武器':'拆分同型武器'}</button>}
        <button onClick={()=>{const slots=groupFor(menuMod.slot),single=rack.single.filter(s=>!slots.includes(s));
          if(!rack.single.includes(menuMod.slot))single.push(...slots);void editRack(st,{single});setMenuSlot(null);
        }}>{rack.single.includes(menuMod.slot)?'开启自动循环':'切换为单次循环'}</button>
        {(menuMod.heatDamage??0)>0&&!menuMod.active&&<button onClick={()=>{void act.repairModuleHeat(menuMod.slot);setMenuSlot(null);}}>使用维修膏</button>}
        <button onClick={()=>setMenuSlot(null)}>关闭</button>
      </div>}

      {/* 左侧紧凑血量百分比与战术系统芯片 */}
      <div className="hud-left-wing">
        <div className="hud-hp-pills mono" title={`护盾 ${shdPct}% · 装甲 ${armPct}% · 结构 ${strPct}%`}>
          <span style={{ color: 'var(--shield)' }}>盾 {shdPct}%</span>
          <span style={{ color: 'var(--armor)' }}>甲 {armPct}%</span>
          <span style={{ color: 'var(--structure)' }}>构 {strPct}%</span>
        </div>
        <TacticalSystemsPanel key={st.shipId} ship={st} />
      </div>

      {/* 中央悬浮 EVE 圆形主仪表盘 + 上方战斗告警与遥测横幅 + 底部贴合油门 */}
      <div className="hud-center-cluster">
        {status}
        <HudAlertStrip st={st} now={now} shdPct={shdPct} armPct={armPct} strPct={strPct} />
        <div className={`hud-flight-banner${isWarping ? ' warping' : ''}`}>
          <div className="hud-flight-main">
            <span className="hud-flight-dot" />
            <span className="hud-flight-text">
              {pending?.shipId === st.shipId ? (
                <>
                  {flightStateText(pending.state, pending.cmd, cmdTargetName(pending.cmd), false)}
                  <small style={{ marginLeft: 5, color: 'var(--gold)' }}>指令传输中</small>
                </>
              ) : (
                flightStateText(state, me.pred.motion.cmd, cmdTargetName(me.pred.motion.cmd), autopilot)
              )}
            </span>
            {cmdTargetDist != null && !isWarping && (
              <span className="hud-flight-dist mono">{formatDistance(cmdTargetDist)}</span>
            )}
          </div>
          {warp && (
            <div className="hud-warp-meter">
              <div className="hud-warp-readout">
                <strong>{flight?.stage ?? '航向对准'}</strong>
                {flight && <span>剩余 {formatDistance(flight.remaining)}</span>}
                <b className="mono">{flight ? `${flight.seconds} s` : `${prep}%`}</b>
              </div>
              <div className="hud-warp-track" role="progressbar" aria-label={flight ? '跃迁航程' : '跃迁对准'}
                aria-valuenow={Math.round(progress)} aria-valuemin={0} aria-valuemax={100}>
                <div className="hud-warp-fill" key={flight?.start ?? 'align'} style={{ transform: `scaleX(${progress / 100})` }} />
              </div>
            </div>
          )}
          {st.selfDestructAt != null && (
            <div className="hud-destruct" role="alert">
              自毁倒计时 {Math.max(0, Math.ceil(st.selfDestructAt - now))} 秒{' '}
              <button onClick={() => void act.req(MsgType.SelfDestruct, { action: 'cancel' })}>取消自毁</button>
            </div>
          )}
        </div>

        <div className="hud-core">
          <svg width={184} height={184} viewBox="0 0 184 184">
            <defs>
              <radialGradient id="hudCoreBg" cx="50%" cy="45%" r="55%">
                <stop offset="0%" stopColor="#0f1c2e" stopOpacity="0.92" />
                <stop offset="100%" stopColor="#050910" stopOpacity="0.88" />
              </radialGradient>
            </defs>
            <circle cx={92} cy={92} r={86} fill="url(#hudCoreBg)" stroke="rgba(79, 209, 255, 0.28)" strokeWidth={1.2} />
            <circle cx={92} cy={92} r={43} fill="rgba(6, 11, 19, 0.92)" stroke="rgba(79, 209, 255, 0.22)" strokeWidth={1} />
            {topArc(78, st.hp.shield / Math.max(1, st.hpMax.shield), 'var(--shield)', 6)}
            {topArc(69, st.hp.armor / Math.max(1, st.hpMax.armor), 'var(--armor)', 6)}
            {topArc(60, st.hp.structure / Math.max(1, st.hpMax.structure), 'var(--structure)', 5.5)}
            {capRing(49, st.energy / Math.max(1, st.energyMax))}
            <text x={92} y={88} textAnchor="middle" fill="#f0f8ff" fontSize={speed >= 10_000 ? 14 : 16} fontWeight={700} fontFamily="var(--mono)">
              {speed >= AU / 1000 ? (speed / AU).toFixed(speed < AU / 100 ? 3 : 2) : speed >= 10_000 ? (speed / 1000).toFixed(speed >= 1e6 ? 0 : 1) : Math.round(speed)}
            </text>
            <text x={92} y={101} textAnchor="middle" fill="#7fa2bf" fontSize={9} fontFamily="var(--mono)">
              {speed >= AU / 1000 ? 'AU/s' : speed >= 10_000 ? 'km/s' : 'm/s'}
            </text>
            <text x={92} y={116} textAnchor="middle" fill="#f0a830" fontSize={10} fontFamily="var(--mono)">
              CAP {Math.round((100 * st.energy) / Math.max(1, st.energyMax))}%
            </text>
          </svg>
        </div>

        <div className="hud-throttle-dock">
          <button type="button" className="hud-stop-btn" title="停船（X）" onClick={() => void act.stop()}>
            <UiIcon name="stop" size={10} />
          </button>
          <div
            className="speed-bar"
            title={`点击或拖动设定速度上限（当前 ${Math.round(st.speedFrac * 100)}% / 最大 ${Math.round(st.maxSpeed)} m/s），滚轮调整 10%`}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              const r = e.currentTarget.getBoundingClientRect();
              draggedSpeed.current = Math.max(0, Math.min(1, Math.round(((e.clientX - r.left) / r.width) * 10) / 10));
              void act.setSpeed(draggedSpeed.current);
            }}
            onPointerMove={(e) => {
              if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
              const r = e.currentTarget.getBoundingClientRect();
              const value = Math.max(0, Math.min(1, Math.round(((e.clientX - r.left) / r.width) * 10) / 10));
              if (value !== draggedSpeed.current) {
                draggedSpeed.current = value;
                void act.setSpeed(value);
              }
            }}
            onLostPointerCapture={() => {
              draggedSpeed.current = null;
            }}
            onWheel={(e) => void act.setSpeed(Math.max(0, Math.min(1, st.speedFrac + (e.deltaY < 0 ? 0.1 : -0.1))))}
          >
            <div className="speed-fill" style={{ width: `${st.speedFrac * 100}%` }} />
            <div className="speed-cur" style={{ left: `${Math.min(100, (speed / Math.max(1, st.maxSpeed)) * 100)}%` }} />
          </div>
          <button
            type="button"
            className="hud-max-btn mono"
            title={`全速推进（最大 ${Math.round(st.maxSpeed)} m/s）`}
            onClick={() => void act.setSpeed(1)}
          >
            {Math.round(st.maxSpeed)}
          </button>
        </div>
      </div>

      {/* 改装件仅在装配台管理。 */}
      <div className="hud-right-wing">
        {(['ore', 'ice', 'gas'] as const).map((kind) => {
          const hold = harvestHoldBar(st.holds, kind);
          if (!hold) return null;
          return (
            <div key={kind} title={holdRestrictionText(`${kind}Only`)} className="hud-hold-bar">
              <div className="mono" style={{ fontSize: 10, color: hold.warn ? hold.color : 'var(--text2)' }}>
                {hold.text}
                {hold.warn ? (hold.frac >= 1 ? ' · 已满' : ' · 将满') : ''}
              </div>
              <div className="hud-hold-track">
                <div style={{ width: `${hold.frac * 100}%`, height: '100%', background: hold.color }} />
              </div>
            </div>
          );
        })}
        {(weaponButtons.length > 0 || !!banks?.weapon) && (
          <div className="hud-rack-row" aria-label="武器模块">
            {heatMeter('weapon', '武器排热量')}
            {ports('weapon',weaponButtons)}
          </div>
        )}
        {(activeButtons.length > 0 || !!banks?.active) && (
          <div className="hud-rack-row" aria-label="主动模块">
            {heatMeter('active', '主动排热量')}
            {ports('active',activeButtons)}
          </div>
        )}
        {!!banks?.passive && <PassiveRack key={st.shipId} shipId={st.shipId} count={banks.passive} inspect={setInfoModule}/>}
      </div>
    </div>
  );
}

/** 锁定目标栏（3.6）：单击切换当前目标，右键解锁。 */
/** 锁定目标栏（3.6）：EVE 标志性圆形三层血量雷达环，单击切换当前目标，右键解锁。 */
export function LockedTargets() {
  useUi((s) => s.tick);
  const st = useUi((s) => s.shipState);
  const me = world.me();
  if (!st || !st.locks.length) return null;

  const arc = (r: number, frac: number, color: string, w: number) => {
    const c = 2 * Math.PI * r;
    const clamped = Math.max(0, Math.min(1, frac));
    return (
      <>
        <circle cx={38} cy={38} r={r} fill="none" stroke="rgba(79, 128, 168, 0.22)" strokeWidth={w} />
        <circle
          cx={38}
          cy={38}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth={w}
          strokeDasharray={`${c * clamped} ${c}`}
          transform="rotate(-90 38 38)"
        />
      </>
    );
  };

  return (
    <div className="locks">
      {st.locks.map((l) => {
        const e = world.entities.get(l.targetId);
        const active = st.activeTarget === l.targetId;
        const hp = e?.hp ?? e?.snap.hp;
        const max = e?.hpMax ?? e?.snap.hpMax;
        const d =
          e && me
            ? Math.max(
                0,
                dist(renderPos(me.pred), e.snap.kind === 'ship' || e.snap.kind === 'wreck' ? renderPos(e.pred) : e.snap.motion.pos) -
                  (e.snap.kind === 'celestial' || e.snap.kind === 'asteroid' || e.snap.kind === 'structure' ? e.snap.radius : 0),
              )
            : null;
        const standingColor = e ? (STANDING_COLOR[e.snap.standing] ?? '#9aa4b2') : '#9aa4b2';
        const icon = e ? overviewIcon(e.snap) : null;
        return (
          <div
            key={l.targetId}
            className={`lock-card${active ? ' active' : ''}${l.progress < 1 ? ' locking' : ''}`}
            title={`${e?.snap.name ?? '?'}（左键设为当前目标 · 右键解锁）`}
            onClick={() => l.progress >= 1 && void act.setActiveTarget(l.targetId)}
            onContextMenu={(ev) => {
              ev.preventDefault();
              void act.unlock(l.targetId);
            }}
          >
            <div className="lock-dial">
              {active && <span className="lock-brackets" aria-hidden="true" />}
              <svg width={76} height={76} viewBox="0 0 76 76">
                <circle cx={38} cy={38} r={34} fill="rgba(6, 11, 19, 0.86)" stroke={active ? 'rgba(240, 168, 48, 0.7)' : 'rgba(94, 136, 174, 0.36)'} strokeWidth={1} />
                {l.progress < 1 ? (
                  <>
                    <circle
                      cx={38}
                      cy={38}
                      r={28}
                      fill="none"
                      stroke="var(--gold)"
                      strokeWidth={2.5}
                      strokeDasharray={`${2 * Math.PI * 28 * l.progress} ${2 * Math.PI * 28}`}
                      transform="rotate(-90 38 38)"
                    />
                    <text x={38} y={42} textAnchor="middle" fill="#f0a830" fontSize={12} fontWeight={700} fontFamily="var(--mono)">
                      {Math.round(l.progress * 100)}%
                    </text>
                  </>
                ) : (
                  <>
                    {hp && max ? (
                      <>
                        {arc(31, hp.shield / Math.max(1, max.shield), 'var(--shield)', 3.2)}
                        {arc(26.5, hp.armor / Math.max(1, max.armor), 'var(--armor)', 3.2)}
                        {arc(22, hp.structure / Math.max(1, max.structure), 'var(--structure)', 3)}
                      </>
                    ) : (
                      <circle cx={38} cy={38} r={28} fill="none" stroke="rgba(79, 209, 255, 0.35)" strokeWidth={1.5} />
                    )}
                    <circle cx={38} cy={38} r={17} fill="rgba(10, 18, 29, 0.94)" stroke={standingColor} strokeWidth={1.2} />
                    {!icon && (
                      <polygon
                        points="38,29 45,38 38,47 31,38"
                        fill="none"
                        stroke={standingColor}
                        strokeWidth={1.5}
                      />
                    )}
                  </>
                )}
              </svg>
              {l.progress >= 1 && icon && <img className="lock-icon" src={icon} alt="" />}
            </div>
            <div className="lock-name" style={{ borderTopColor: standingColor }}>
              {e?.snap.name ?? '?'}
            </div>
            {d != null && <div className="lock-dist mono">{formatDistance(d)}</div>}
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

const ALIAS_KEY = 'xj:squad-aliases';
function loadSquadAliases(): Record<number, string> {
  try {
    return JSON.parse(localStorage.getItem(ALIAS_KEY) || '{}') as Record<number, string>;
  } catch {
    return {};
  }
}

/** 舰长视角伴飞战术微卡片：可视化中队血条、职能标识、快捷集火/护航/撤退与一键切入指挥视角。 */
export function FleetQuickBar() {
  useUi((s) => s.tick);
  const squads = useUi((s) => s.squadrons).filter((q) => q.canCommand || (q.owner != null && q.owner === world.myCharId));
  const [confirmRetreat, setConfirmRetreat] = useState(false);
  const [aliases, setAliases] = useState<Record<number, string>>(loadSquadAliases);
  if (!squads.length) return null;
  const ORDER: Record<string, { label: string; color: string }> = {
    idle: { label: '待命', color: 'var(--text3)' },
    follow: { label: '护航', color: '#70b8ff' },
    attack: { label: '交战', color: '#ff6e76' },
    moveTo: { label: '行军', color: '#4fd1ff' },
    retreat: { label: '撤退', color: '#f5a524' },
  };
  const rename = (id: number, fallback: string) => {
    const nextName = window.prompt('为该伴飞中队设置专属呼号（留空恢复默认）：', aliases[id] ?? fallback);
    if (nextName == null) return;
    const next = { ...aliases };
    const trimmed = nextName.trim().slice(0, 14);
    if (trimmed) next[id] = trimmed;
    else delete next[id];
    setAliases(next);
    try {
      localStorage.setItem(ALIAS_KEY, JSON.stringify(next));
    } catch {
      // 忽略存储限制
    }
  };
  const totalShips = squads.reduce((n, q) => n + q.shipIds.length, 0);
  return (
    <div className="quickbar">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
        <span style={{ color: 'var(--accent)', fontWeight: 600 }}>伴飞舰队 · {squads.length} 队（{totalShips} 艘）</span>
        <button type="button" style={{ height: 22, fontSize: 11 }} onClick={() => openWindowIntent('military', { tab: 'fleets' })}>
          军队管理
        </button>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 6 }}>
        {squads.map((q) => {
          const role = squadRoleMeta(q.shipType);
          const ord = ORDER[q.order.kind] ?? ORDER.idle;
          let hp = 0;
          let max = 0;
          for (const id of q.shipIds) {
            const e = world.entities.get(id);
            if (e?.hp && e.hpMax) {
              hp += e.hp.shield + e.hp.armor + e.hp.structure;
              max += e.hpMax.shield + e.hpMax.armor + e.hpMax.structure;
            }
          }
          const pct = max > 0 ? Math.round((100 * hp) / max) : 100;
          return (
            <div key={q.id} style={{ padding: '4px 6px', border: '1px solid var(--border-subtle)', background: 'rgba(10,18,30,0.72)', borderRadius: 2 }}>
              <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', margin: 0 }}>
                <span
                  style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                  title="点击自定义该中队专属呼号"
                  onClick={() => rename(q.id, q.name)}
                >
                  <span style={{ color: role.color }}>{role.glyph}</span>
                  <span>{aliases[q.id] ?? q.name}</span>
                  <span className="mono" style={{ color: 'var(--text2)', fontSize: 11 }}>×{q.shipIds.length}</span>
                </span>
                <span style={{ color: ord.color, fontSize: 11 }}>{ord.label}</span>
              </div>
              <div style={{ height: 3, background: 'rgba(255,255,255,0.08)', borderRadius: 1, marginTop: 3, overflow: 'hidden' }}>
                <div style={{ width: `${pct}%`, height: '100%', background: pct > 60 ? '#2ee59d' : pct > 30 ? '#f5a524' : '#ff5c66' }} />
              </div>
            </div>
          );
        })}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 4 }}>
        <button style={{ height: 28, padding: 0, fontSize: 11, borderColor: 'rgba(255,77,90,0.55)', color: '#ffb4b8' }} title={`集火目标 (${bindingLabel('fleet.focusMyTarget')})`} onClick={() => void act.quickOrder('focusMyTarget')}>
          ⚔ 集火
        </button>
        <button style={{ height: 28, padding: 0, fontSize: 11 }} title={`贴身护航 (${bindingLabel('fleet.followMe')})`} onClick={() => void act.quickOrder('followMe')}>
          🛡 护航
        </button>
        <button style={{ height: 28, padding: 0, fontSize: 11 }} className="btn-primary" onClick={() => useUi.getState().set({ view: 'command', tactical: true })} title="切入全局 3D RTS 指挥视角（Tab）">
          🗺 指挥
        </button>
        {confirmRetreat ? (
          <button
            style={{ height: 28, padding: 0, fontSize: 11 }}
            className="danger"
            onClick={() => {
              setConfirmRetreat(false);
              void act.quickOrder('retreat');
            }}
          >
            确认撤
          </button>
        ) : (
          <button style={{ height: 28, padding: 0, fontSize: 11 }} onClick={() => setConfirmRetreat(true)}>↩ 撤退</button>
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
  const [inspect,setInspect]=useState<{key:string;name:string}|null>(null);
  const m = useUi((s) => s.contextMenu);
  const scale = useDesktop((s) => s.prefs.scale);
  const group = usePlayerGroup((s) => s.group);
  const bookmarks = useUi((s) => s.bookmarks);
  const systemId = useUi((s) => s.location?.systemId);
  const menuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!m || !el) return;
    const place = () => {
      el.style.left = `${Math.max(0, Math.min(m.x / scale, window.innerWidth / scale - el.offsetWidth))}px`;
      el.style.top = `${Math.max(0, Math.min(m.y / scale, window.innerHeight / scale - el.offsetHeight))}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    window.addEventListener('resize', place);
    return () => { observer.disconnect(); window.removeEventListener('resize', place); };
  }, [m, scale]);
  if (!m) return inspect?<InfoDialog typeKey={inspect.key} title={inspect.name} onClose={()=>setInspect(null)}/>:null;
  const close = () => useUi.getState().set({ contextMenu: null });
  const e = m.entityId != null ? world.entities.get(m.entityId) : undefined;
  const itemKey = e?.snap.kind === 'asteroid' ? e.snap.ore ?? e.snap.typeKey
    : e?.snap.kind === 'structure' ? Object.values(pack.items).find(i=>i.structureType===e.snap.structure?.typeKey && i.structureType)?.key
    : e?.snap.typeKey;
  const bookmark = m.bookmarkId == null ? undefined : bookmarks.find((b) => b.id === m.bookmarkId);
  if (m.bookmarkId != null && !bookmark) return null;
  const localBookmarks = bookmarks.filter((b) => b.systemId === systemId && !b.systemOnly);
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
    <div ref={menuRef} className="ctxmenu" style={{ maxHeight: `calc(100vh / ${scale})`, overflowY: 'auto', boxSizing: 'border-box' }} onPointerDown={(ev) => ev.stopPropagation()}>
      {m.candidates?.length?<>
        <div className="title">选择对象</div>{m.candidates.filter(id=>world.entities.has(id)).map(id=><button key={id} className="item"
          onClick={()=>useUi.getState().set({contextMenu:{x:m.x,y:m.y,entityId:id},selectedId:id})}>{world.entities.get(id)!.snap.name} · {typeName(id)}</button>)}
      </>:bookmark ? (
        <>
          <div className="title">{bookmark.name}</div>
          {item('对准', () => void act.alignBookmark(bookmark.id), bindingLabel('flight.align'))}
          {WARP_PRESETS.map((v) => item(`跃迁至 ${v === 0 ? '0 km' : km(v)}`, () => void act.warpBookmark(bookmark.id, v)))}
        </>
      ) : e?.snap.kind === 'asteroid' ? (
        <>
          <AsteroidMenu id={e.snap.id} name={e.snap.name} close={close} />
          {itemKey && pack.items[itemKey] && item('获取',()=>showSources(itemKey))}
        </>
      ) : e?.snap.kind === 'structure' && !pack.npcs[e.snap.typeKey] ? (
        <>
          <StructureMenu id={e.snap.id} close={close} />
          {itemKey && item('获取建筑套件',()=>showSources(itemKey))}
          {item('保存书签', () => void act.saveBookmark(e.snap.id))}
        </>
      ) : e&&e.snap.id===world.myShipId ? <>
          <div className="title">{e.snap.name}</div>
          {item('停船',()=>void act.stop())}
          {item('打开货舱',()=>{const ui=useUi.getState();ui.set({windows:{...ui.windows,inventory:true}});})}
          {item('舰载单位与无人机舱',()=>openTacticalSystems())}
          {item('查看装配',()=>{const ui=useUi.getState();ui.set({windows:{...ui.windows,fitting:true}});})}
          {item('查看信息',()=>setInspect({key:e.snap.typeKey,name:e.snap.name}))}
          {itemKey && pack.items[itemKey] && item('获取',()=>showSources(itemKey))}
          {item('保存当前位置',()=>void act.saveBookmark())}
          {item('自毁座舰…',()=>{
            if(window.confirm('启动座舰自毁程序？')&&window.confirm('舰船将在 60 秒后自毁，保险免赔。确认启动？'))void act.req(MsgType.SelfDestruct,{action:'arm',confirmed:true});
          })}
      </> : e ? (
        <>
          <div className="title">{e.snap.name}</div>
          {item('查看信息',()=>setInspect({key:e.snap.typeKey,name:e.snap.name}))}
          {itemKey && pack.items[itemKey] && item('获取',()=>showSources(itemKey))}
          {e.snap.typeKey === 'threat_spoils' && item('查看战利品', () => openWindowIntent('pve', { tab: 'threat' }))}
          {e.snap.kind === 'wreck' && item('打开货物', () => openWreckPanel(e.snap.id))}
          {e.snap.wreck?.salvageable && item('打捞', () => void activateWreckTools(e.snap.id, 'salvager'))}
          {e.snap.kind === 'wreck' && item('牵引', () => void activateWreckTools(e.snap.id, 'tractorBeam'))}
          {item('接近', () => void act.approach(e.snap.id), bindingLabel('flight.approach'))}
          {ORBIT_PRESETS.filter((v) => v >= 1000 && v <= 30_000).map((v) => item(`环绕 ${km(v)}`, () => void act.orbit(e.snap.id, v)))}
          {item('保持距离 10 km', () => void act.keepRange(e.snap.id, 10_000), bindingLabel('flight.keepRange'))}
          {item('对准', () => void act.align(e.snap.id), bindingLabel('flight.align'))}
            {(e.snap.standing !== 'player' || group?.members.some((p) => p.shipId === e.snap.id)) && WARP_PRESETS.slice(0, 4).map((v) => item(`跃迁至 ${v === 0 ? '0 km' : km(v)}`, () => void act.warpTo(e.snap.id, v), v === 0 ? bindingLabel('flight.warp') : ''))}
            {e.snap.standing === 'player' && e.snap.owner != null && (!group || group.leaderId === useUi.getState().characterId) && !group?.members.some((p) => p.charId === e.snap.owner) && item('邀请加入编队', () => void act.req(MsgType.FleetGroupInvite, {charId:e.snap.owner}))}
          {(e.snap.kind === 'ship' || e.snap.kind === 'structure' || e.snap.kind === 'wreck') && item('锁定', () => void act.lock(e.snap.id), 'Ctrl+左键')}
          {(e.snap.kind === 'ship' || e.snap.kind === 'structure' || e.snap.kind === 'wreck') && item('解锁', () => void act.unlock(e.snap.id))}
          {e.snap.celestial === 'station' && item('停靠', () => void act.dock(e.snap.id), bindingLabel('flight.dock'))}
          {e.snap.celestial === 'stargate' && item('跳跃', () => void act.jumpGate(e.snap.id), bindingLabel('flight.dock'))}
          {e.snap.celestial === 'station' && e.snap.staticId != null && item('设为目的地', () => void act.setDestination(e.snap.staticId!))}
          {e.snap.celestial === 'stargate' && e.snap.gateDest && item(`设为目的地（${e.snap.gateDest.name}）`, () => void act.setDestination(e.snap.gateDest!.systemId))}
          {isBookmarkSource(e.snap.kind) && item('保存书签', () => void act.saveBookmark(e.snap.id))}
          {item('选中', () => useUi.getState().set({ selectedId: e.snap.id }))}
        </>
      ) : (
        <>
          <div className="title">太空</div>
            {(['star','planet','stargate','station','asteroidBelt','beacon'] as const).map((kind,i)=>{
              const places=[...world.entities.values()].filter(e=>kind==='beacon'?e.snap.kind==='beacon':e.snap.celestial===kind);
              return places.length>0&&<details key={kind}><summary className="item">{['恒星','行星','星门','空间站','小行星带','信标'][i]} ▸</summary>
                {places.map(p=><button className="item" key={p.snap.id} onClick={()=>useUi.getState().set({selectedId:p.snap.id,contextMenu:{x:m.x,y:m.y,entityId:p.snap.id}})}>{p.snap.name}</button>)}</details>;
            })}
          {item('停船', () => void act.stop(), bindingLabel('flight.stop'))}
          {item('在此保存书签', () => void act.saveBookmark(), bindingLabel('flight.bookmark'))}
          {localBookmarks.length > 0 && (
            <details>
              <summary className="item">书签　▸</summary>
              {localBookmarks.map((b) => (
                <details key={b.id} style={{ marginLeft: 12 }}>
                  <summary className="item">{b.name}　▸</summary>
                  {item('对准', () => void act.alignBookmark(b.id))}
                  {WARP_PRESETS.map((v) => item(`跃迁至 ${v === 0 ? '0 km' : km(v)}`, () => void act.warpBookmark(b.id, v)))}
                </details>
              ))}
            </details>
          )}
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
