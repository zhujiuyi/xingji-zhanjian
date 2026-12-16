import { ERROR_TEXT } from '@xj/shared/protocol/errors';
import { loadConfigPack } from '@xj/shared/config/pack';
import {
  MsgType,
  type Attitude,
  type CombatEventsPayload,
  type DataChangedPayload,
  type DevCommandPayload,
  type EntitySnapshot,
  type MotionUpdatePayload,
  type NotifyPayload,
  type ShipStatePayload,
  type StationCommandStatePayload,
  type SquadronInfo,
  type SquadronOrder,
  type SystemEnterPayload,
  type WelcomePayload,
  type SquadronStatePayload,
  type TacticSkillState,
} from '@xj/shared/protocol/messages';
import type { Vec3 } from '@xj/shared/math/vec3';
import type { FlightState, MoveCmd } from '@xj/shared/protocol/messages';
import { create } from 'zustand';
import type { BookmarkView } from '@xj/shared/world/bookmark';
import { Connection, type Reply } from '../net/connection';
import { useJumpMap } from '../map/capital/state';
import { useUi, type RouteStateUi } from '../state/store';
import { rackLayout, groupFor } from './moduleRack';
import { useKeybinds } from '../input/bindings';
import type { KeybindOverrides, KeybindsView } from '@xj/shared/input/keybinds';
import { world } from '../state/world';
import { HOLD_LABELS, labelForHold } from '../ui/inventory/holdLabels';
import { miningErrorText } from '../ui/mining';
import { clearFloaters, pushBountyFloater, pushDamageFloater } from '../scene/combatFloaters';
import { soundEngine, type SoundId } from '../audio/soundEngine';
import { useCombatAlerts } from '../audio/combatAlerts';
import { useExplorationFog } from '../map/explorationFog';

const audioPack = loadConfigPack();
let prevLockedBy = 0;
let prevLockDoneCount = 0;
let prevWarpState: string | null = null;

function weaponSoundFor(weaponKey: string): SoundId {
  const m = audioPack.modules[weaponKey];
  if (!m) return 'fire_kinetic';
  if (m.family === 'missile') return 'fire_missile';
  const d = m.damage;
  if (d) {
    if (d.therm > d.kin && d.therm >= d.exp && d.therm >= d.cor) return 'fire_laser';
    if (d.cor > d.kin && d.cor >= d.therm && d.cor >= d.exp) return 'fire_corrosive';
  }
  return 'fire_kinetic';
}

export const conn = new Connection();
export const useMaintenanceNotice=create(()=>({startAt:0,endAt:0}));

function fmtDistance(m: unknown): string {
  const n = Number(m);
  if (!Number.isFinite(n)) return '';
  return n >= 10_000 ? `${(n / 1000).toFixed(0)} km` : n >= 1000 ? `${(n / 1000).toFixed(1)} km` : `${n.toFixed(0)} m`;
}

/** 把错误回应显示在屏幕中上方（《操作与界面设计》2.2）。 */
export function showError(r: Reply, type?: MsgType): void {
  if (r.ok || !r.code) return;
  let text = ERROR_TEXT[r.code] ?? r.code;
  const p = r.params ?? {};
  if(r.code==='INTERNAL'&&p.traceId)text+=`（记录号 ${p.traceId}）`;
  if (r.code === 'OUT_OF_RANGE' && p.distance != null) text += `：当前 ${fmtDistance(p.distance)}，需要 ${fmtDistance(p.required)} 以内`;
  if (r.code === 'OUT_OF_RANGE' && p.required === 150_000) text = `距离太近，无法跃迁（至少 150 km）`;
  if (r.code === 'ILLEGAL_TARGET' && p.reason === 'notLocked') text = '需要先锁定目标';
  if (r.code === 'ILLEGAL_TARGET' && p.reason === 'noTarget') text = '没有当前目标';
  if (r.code === 'INVALID_INPUT' && p.reason === 'warping') text = '跃迁中，无法执行';
  if (r.code === 'INVALID_INPUT' && p.reason === 'maxLocks') text = `锁定数已达上限（${p.max}）`;
  if (r.code === 'NOT_ENOUGH_ENERGY') text = '能量不足';
  if (r.code === 'INVALID_INPUT' && p.reason === 'jumping') text = '跳跃中，无法执行';
  if (r.code === 'INVALID_INPUT' && p.reason === 'docking') text = '停靠中，无法执行';
  if (r.code === 'ILLEGAL_TARGET' && p.reason === 'protected') text = '目标处于保护期，无法锁定';
  if (r.code === 'ILLEGAL_TARGET' && p.reason === 'highsecNoPvp') text = '高安星系里不能攻击其他玩家（执法上线前的临时规则）';
  if (p.reason === 'securityOfficer') text = '执法舰不接受锁定';
  if (p.reason === 'safetyLock') text = '交战安全锁拦截了非法攻击';
  if (p.reason === 'criminalDock') text = '罪犯标记期间无法驾驶舰船停靠';
  if (p.reason === 'standingDock') text = '势力声望过低，空间站拒绝停靠';
  if (p.reason === 'unflaggedDock') text = '无旗者据点只允许治安值不高于 0 的角色停靠';
  if (p.reason === 'criminalGate') text = '高安罪犯标记期间无法驾驶舰船跳门';
  if (p.reason === 'wantedNewbie') text = '通缉角色无法进入新手星系';
  if (p.reason === 'capitalGate') text = '旗舰级舰船须使用跳跃引擎或跳跃桥';
  if (p.reason === 'beaconDeployed') text = '跳跃信标展开期间舰船固定在原位';
  if (p.reason === 'chooseJumpBeacon') text = '请在星图的跳跃航行面板中选择跳跃信标';
  if (p.reason === 'jumpRouteUnavailable') text = '当前信标无法组成旗舰行军路线';
  if (p.reason === 'jumpSystemControl') text = '需要控制星系的首府星球';
  if (p.reason === 'jumpBridgeSystem') text = '每个星系只能部署一座跳跃桥';
  if (p.reason === 'bridgeUnavailable') text = '桥端需要保持在线、获准使用且有氘晶';
  if (p.reason === 'needsSuperShipyard') text = '旗舰招募需要运行中的超级船坞';
  if (p.reason === 'publicContributionPermission') text = '使用公共贡献需要领袖权限，或同时具备金库与项目职务';
  if (p.reason === 'publicContributionBalance') text = `公共贡献库余额不足，需要 ${p.need} 点，现有 ${p.have} 点`;
  if (p.reason === 'jumpFuel') text = `氘晶不足，需要 ${p.need}，现有 ${p.have}`;
  if (r.code === 'OUT_OF_RANGE' && (type === MsgType.JumpDrive || type === MsgType.JumpBridgePair) && p.distance != null) {
    text = `星系相距 ${Number(p.distance).toFixed(2)} 光年，最大距离 ${p.required} 光年`;
  }
  if (p.reason === 'resourceReserved') text = '领主已保留该资源点，你没有开采权限';
  if (p.reason === 'resourceLord') text = '只有当前持有封地的军团团长可以管理开采权限';
  if (p.reason === 'resourceNeedsScan') text = '请先扫描定位资源点';
  if (p.reason === 'unknownResourceGuest') text = '有授权角色名无法找到';
  if (r.code === 'COMBAT_TIMER') text = `交战计时中，${p.remaining ?? ''} 秒内不能跳门或停靠`;
  if (r.code === 'CARGO_FULL' && p.need != null) {
    const hold = labelForHold(p.reason) ?? HOLD_LABELS.cargo;
    text = `${hold}放不下：需要 ${p.need} m³，剩余 ${Math.floor(Number(p.free ?? 0))} m³`;
  }
  text = miningErrorText(r.code, p) ?? text;
  if (r.code === 'NOT_DOCKED') text = p.reason === 'otherStation' ? '物品不在当前空间站' : '需要停靠在空间站';
  if (r.code === 'INVALID_INPUT' && p.reason === 'activeShip') text = '不能对当前驾驶的舰船这样做';
  if (r.code === 'INVALID_INPUT' && p.reason === 'damaged') text = '舰船受损，先修理再打包';
  if (r.code === 'INVALID_INPUT' && p.reason === 'fitted') text = '舰船还装着模块，先卸下';
  if (r.code === 'INVALID_INPUT' && p.reason === 'cargoNotEmpty') text = '舰船舱位里还有物品';
  if (r.code === 'INVALID_INPUT' && p.reason === 'slotTaken') text = '这个槽位已经装了模块';
  if (r.code === 'INVALID_INPUT' && p.reason === 'size') text = '模块尺寸不适合这艘船';
  if (r.code === 'INVALID_INPUT' && p.reason === 'slotType') text = '槽位类型不对';
  if (r.code === 'INVALID_INPUT' && p.reason === 'limitGroup') text = '同类模块只能装 1 个';
  if (r.code === 'INVALID_INPUT' && p.reason === 'rigCapacity') text = '舰船的改装容量不足';
  if (r.code === 'INVALID_INPUT' && p.reason === 'turretHardpoint') text = '舰船的炮塔安装位已满';
  if (r.code === 'INVALID_INPUT' && p.reason === 'missileHardpoint') text = '舰船的发射器安装位已满';
  if (r.code === 'INVALID_INPUT' && p.reason === 'route') text = '当前舰体的技术路线无法装配这种模块';
  if (r.code === 'INVALID_INPUT' && p.reason === 'role') text = '当前舰体的职能无法装配这种模块';
  if (p.reason === 'moduleBurned') text = '模块已烧毁，维修后才能激活';
  if (p.reason === 'moduleOffline') text = '模块已离线，请在装配中上线';
  if (p.reason === 'moduleHeatDamage') text = '模块有热损伤，请先修理舰船';
  if (p.reason === 'noOverload') text = '这个模块无法超载';
  if (p.reason === 'rackOverheated') text = '这一排模块需要先降温';
  if (p.reason === 'moduleRepairing') text = '请关闭模块，并等待当前周期或修复结束';
  if (p.reason === 'noRepairPaste') text = '货舱没有维修膏';
  if (p.reason === 'siegeStance') text = '请展开无畏舰的炮击姿态';
  if (p.reason === 'siegeTravelBlocked') text = '请先收起炮击姿态或结束主炮充能';
  if (p.reason === 'forwardDockAccess') text = '前线船坞仅接待舰主和同编队的巡洋舰及以下舰船';
  if (p.reason === 'forwardDockFuel') text = '展开前线船坞需要携带燃料棒';
  if (p.reason === 'superWeaponTarget') text = '超级主炮只能在高安以外攻击旗舰级舰船或建筑';
  if (p.reason === 'superWeaponCooldown') text = '超级主炮正在冷却';
  if (r.code === 'INVALID_INPUT' && p.reason === 'agentLimit') text = `代理人任务名额不足，同时最多 ${p.max} 份`;
  if (r.code === 'INVALID_INPUT' && p.reason === 'contractReserved') text = '剩余采购份额已被预留';
  if (r.code === 'INVALID_INPUT' && p.reason === 'contractClosed') text = '采购合同已结束';
  if (r.code === 'INVALID_INPUT' && p.field === 'destination') text = '目的地不可达';
  if (p.reason === 'riftClosed') text = '裂隙通道已关闭';
  if (p.reason === 'riftStability') text = `裂隙稳定度不足，穿越需要 ${p.need} 点，当前剩余 ${p.have} 点`;
  if (p.reason === 'riftSkill') text = `穿越此通道需要裂隙航行 ${p.level} 级`;
  if (p.reason === 'riftShipClass') text = '当前舰级无法穿越此裂隙通道';
  if (p.reason === 'riftNeedsScan') text = '请先用探针扫描定位裂隙通道';
  if (p.reason === 'bookmarkInstance') text = '临时星系中的位置无法保存为书签';
  if (p.reason === 'bookmarkMissing') text = '书签不存在';
  if (p.reason === 'bookmarkOtherSystem') text = '请先前往书签所在星系';
  if (p.reason === 'bookmarkNeedsLocation') text = '请先通过任务指引定位目标';
  if (p.reason === 'newerMovement') text = '已执行更新的飞行指令';
  if (p.reason === 'corpAnnouncementLimit') text = '军团最多保留 5 条置顶公告';
  if (p.reason === 'corpEventTime') text = '活动开始时间必须晚于现在';
  if (p.reason === 'chatMuted') text = '你在此频道被禁言';
  if (p.reason === 'groupNameTaken') text = '该名称已使用';
  if (p.reason === 'delegationBudget') text = '超出本项托管的补员预算';
  if (p.reason === 'delegationScope') text = '目标不在此项托管范围内';
  if (p.reason === 'stationCommandFacility') text = '本站未提供实时指挥终端';
  if (p.reason === 'stationCommandFleet') text = '本星系没有可实时指挥的舰队';
  if (p.reason === 'stationCommandClosed') text = '请先打开驻站实时指挥';
  if (p.reason === 'corpLeaderActive') text = '仅副军团长可在军团长连续缺席满规定天数后接任';
  if (type === MsgType.RiftTraverse && r.code === 'OUT_OF_RANGE') text = `请接近通道至 ${fmtDistance(p.required)} 以内`;
  if (type === MsgType.RiftTraverse && r.code === 'COMBAT_TIMER') text = '跃迁或交战计时期间无法穿越裂隙通道';
  useUi.getState().toast(text);
}

export async function req(type: MsgType, payload?: unknown): Promise<Reply> {
  let r = await conn.request(type, payload);
  if ((type === MsgType.JumpDrive || type === MsgType.JumpBridgeCross) && r.params?.reason === 'rookieTravel') {
    const action = type === MsgType.JumpDrive ? '旗舰跳跃' : '通过跳跃桥';
    if (!confirmRookieTravel(r.params.band, action)) return r;
    r = await conn.request(type, { ...(payload as Record<string, unknown>), confirmed: true });
  }
  if ([MsgType.ModuleActivate, MsgType.CraftOrder, MsgType.RouteAbility].includes(type) && r.params?.reason === 'safetyConfirm') {
    if (!window.confirm('攻击会扣除治安值并触发罪犯标记。在高安星系，执法舰队会击毁你的舰船。确认攻击？')) return r;
    r = await conn.request(type, { ...(payload as Record<string, unknown>), target: r.params.target, confirmed: true });
  }
  if ((type === MsgType.UnfitModule || type === MsgType.ApplyFitting) && r.params?.reason === 'confirmRigRemoval') {
    if (!window.confirm('拆下的改装件会销毁。确认继续？')) return r;
    r = await conn.request(type, { ...(payload as Record<string, unknown>), destroyRigs: true });
  }
  showError(r, type);
  return r;
}

// —— 飞行 ——
export const useFlightPending = create(()=>({command:null as {shipId:number;cmd:MoveCmd;state:FlightState}|null}));
let lastOrder: {key:string;at:number;result:Promise<Reply>}|undefined;
function sendFlight(type:MsgType,payload:unknown,cmd:MoveCmd) {
  const ship=world.me();
  if(!ship||['warping','jumping','docking'].includes(ship.pred.motion.state))return req(type,payload);
  const key=JSON.stringify([ship.snap.id,world.systemName,type,payload]);
  const at=performance.now();
  if(lastOrder?.key===key&&at-lastOrder.at<300)return lastOrder.result;
  const state:FlightState=cmd.kind==='warp'?'warpPrep':cmd.kind==='stop'?'idle':cmd.kind==='jump'?'gateApproach':cmd.kind==='dock'?'dockApproach':cmd.kind==='moveTo'?'direction':cmd.kind;
  const command={shipId:ship.snap.id,cmd,state};
  const prediction={...ship.pred.motion,cmd,state};
  ship.pred.motion=prediction;
  useFlightPending.setState({command});
  const finish=(ok:boolean)=>{
    if(useFlightPending.getState().command!==command)return;
    if(!ok&&ship.pred.motion===prediction)ship.pred.motion=ship.snap.motion;
    useFlightPending.setState({command:null});
  };
  const result=req(type,payload).then(r=>{finish(r.ok);return r;},e=>{finish(false);throw e;});
  lastOrder={key,at,result};
  return result;
}
export const moveDirection = (dir: Vec3) => sendFlight(MsgType.MoveDirection, { dir }, {kind:'direction',dir});
export const approach = (target: number) => sendFlight(MsgType.Approach, { target }, {kind:'approach',target});
export const orbit = (target: number, radius = useUi.getState().orbitRange) => sendFlight(MsgType.Orbit, { target, radius },{kind:'orbit',target,radius});
export const keepRange = (target: number, range = useUi.getState().keepRange) => sendFlight(MsgType.KeepRange, { target, range },{kind:'keepRange',target,range});
export const align = (target: number) => sendFlight(MsgType.Align, { target },{kind:'align',target});
export const warpTo = (target: number, landing = useUi.getState().warpLanding) => sendFlight(MsgType.WarpTo, { target, landing },{kind:'warp',target,landing});
export const stop = () => sendFlight(MsgType.Stop,undefined,{kind:'stop'});
export const setSpeed = (frac: number) => req(MsgType.SetSpeed, { frac });

// —— 战斗 ——
export const lock = (target: number) => req(MsgType.Lock, { target });
export const unlock = (target: number) => req(MsgType.Unlock, { target });
export const setActiveTarget = (target: number) => req(MsgType.SetActiveTarget, { target });
export function toggleModule(slot: number): void {
  const st = useUi.getState().shipState;
  const m = st?.modules.find((x) => x.slot === slot);
  if (!m) return;
  if (loadConfigPack().modules[m.key]?.family === 'jumpDrive') {
    const ui = useUi.getState();
    useJumpMap.getState().openPanel();
    ui.set({ windows: { ...ui.windows, map: 'nav' } });
    return;
  }
  const slots=groupFor(slot);
  const stop=st!.modules.some(x=>slots.includes(x.slot)&&x.active&&!x.stopping);
  const once=rackLayout(st!.shipId).single.includes(slot);
  if(slots.length>1)void req(MsgType.RackCommand,{slots,stop,once});
  else if(stop)void req(MsgType.ModuleDeactivate,{slot});
  else void req(MsgType.ModuleActivate,{slot,once});
}

export function toggleOverload(slot: number): void {
  const module = useUi.getState().shipState?.modules.find((entry) => entry.slot === slot);
  if (module) void req(MsgType.ModuleOverload, { slot, enabled: !module.overloadRequested });
}

export const repairModuleHeat = (slot: number) => req(MsgType.ModuleHeatRepair, { slot });

// —— 指挥 ——
export const quickOrder = (kind: 'focusMyTarget' | 'followMe' | 'retreat') => req(MsgType.FleetQuickOrder, { kind });
export const commandOrder = (squadronIds: number[], order: SquadronOrder) => req(MsgType.CommandOrder, { squadronIds, order });
export const setStance = (squadronIds: number[], attitude: Attitude) => req(MsgType.SquadronStance, { squadronIds, attitude });
export const setStationCommand = (active: boolean) => req(MsgType.StationCommand, { active });
export const useTacticSkill = (squadronIds: number[], skill: TacticSkillState['skill']) => req(MsgType.TacticSkillUse, { squadronIds, skill });
export const setFormation = (squadronIds: number[], formation: NonNullable<SquadronInfo['formation']>) => req(MsgType.SquadronFormation, { squadronIds, formation });
export const dev = (c: DevCommandPayload) => req(MsgType.DevCommand, c);

// —— 停靠、跳门、目的地（M1）——
export const dock = (station: number) => req(MsgType.Dock, { station });
export const undock = () => req(MsgType.Undock);
function confirmRookieTravel(band: unknown, action = '跳门'): boolean {
  const warning = band === 'null'
    ? '首次进入无主区。这里没有 NPC 执法，其他玩家可以攻击你，舰船及货物可能丢失。'
    : '首次进入低安全区。离开星门与空间站后没有高安执法保护，舰船及货物可能丢失。';
  return window.confirm(`${warning}确认${action}？`);
}

export const jumpGate = async (gate: number) => {
  const result = await conn.request(MsgType.JumpGate, { gate });
  if (!result.ok && result.params?.reason === 'rookieTravel') {
    return confirmRookieTravel(result.params.band) ? req(MsgType.JumpGate, { gate, confirmed: true }) : result;
  }
  if (!result.ok) showError(result, MsgType.JumpGate);
  return result;
};
export const setDestination = (
  destination: number | null,
  o: { waypoints?: number[]; avoid?: number[]; preference?: 'shortest' | 'safest' | 'avoidLowsec' } = {},
) => req(MsgType.SetDestination, { destination, ...o });
export const toggleAutopilot = (on: boolean) => req(MsgType.AutopilotToggle, { on });
export const repairShip = (shipId: number) => req(MsgType.RepairShip, { shipId });
/** 换船：成功后同步界面和世界状态里的当前座舰。 */
export const boardShip = async (shipId: number) => {
  const r = await req(MsgType.BoardShip, { shipId });
  if (r.ok) {
    world.myShipId = shipId;
    useUi.getState().set({ shipId });
  }
  return r;
};

/** 按待命指令（Q/W/E/A/S/D）作用于对象。 */
export function runPending(kind: NonNullable<ReturnType<typeof useUi.getState>['pending']>, id: number): void {
  switch (kind) {
    case 'approach':
      void approach(id);
      break;
    case 'orbit':
      void orbit(id);
      break;
    case 'keepRange':
      void keepRange(id);
      break;
    case 'align':
      void align(id);
      break;
    case 'warp':
      void warpTo(id);
      break;
    case 'dock': {
      const e = world.entities.get(id);
      if (e?.snap.celestial === 'station') void dock(id);
      // 玩家空间站（建筑实体，M5）：动态导入避免和 structureState 循环引用，停靠权限提示中文化
      else if (e?.snap.kind === 'structure') void import('../ui/structure/structureState').then((m) => m.dockAtStructure(id));
      else if (e?.snap.celestial === 'stargate') void jumpGate(id);
      else useUi.getState().toast('只能对空间站停靠、对星门跳跃', 'info');
      break;
    }
  }
}

let wired = false;

/** 连接服务器并把推送接到世界状态和界面状态上（已登录且已有角色）。 */
export async function startGame(): Promise<void> {
  const ui = useUi.getState();
  ui.set({ phase: 'connecting' });
  if (!wired) {
    wired = true;
    conn.on(MsgType.Welcome, (p) => {
      const w = p as WelcomePayload;
      world.myShipId = w.shipId;
      world.myCharId = w.characterId;
      world.playerName = w.characterName;
      useUi.getState().set({ characterId: w.characterId, characterName: w.characterName, shipId: w.shipId, bookmarks: [] });
    });
    conn.on(MsgType.SystemEnter, (p) => {
      const e = p as SystemEnterPayload;
      const prev = useUi.getState().location;
      world.enterSystem(e);
      const station = e.dockedStationId;
      useExplorationFog.getState().record(useUi.getState().characterId, e.systemId);
      clearFloaters();
      prevLockedBy = 0;
      prevLockDoneCount = 0;
      prevWarpState = null;
      soundEngine.setAmbient(station != null ? 'hangar' : 'space');
      if (prev && prev.stationId == null && station != null) soundEngine.play('dock');
      else if (prev && prev.stationId != null && station == null) soundEngine.play('undock');
      useCombatAlerts.getState().clear();
      useUi.getState().set({
        location: {
          systemId: e.systemId, systemName: e.systemName, regionName: e.regionName,
          band: e.band, security: e.security, stationId: station, rift: e.rift, raid: e.raid,
          forwardDockName: e.forwardDockName,
          stationCommandAvailable: e.stationCommandAvailable,
        },
        shipId: e.shipId,
        wallet: e.wallet,
        jumping: false,
        selectedId: null,
        pending: null,
        contextMenu: null,
        shipState: station != null ? null : useUi.getState().shipState,
        view: station != null || prev?.stationId != null ? 'captain' : useUi.getState().view,
        squadrons: [],
        tacticSkills: [],
        cmdSelection: [],
      });
      // 跳门抵达：屏幕中上方横幅 3 s（星系名、安全区、主权，《操作与界面设计》1.4）
      if (station == null && prev && prev.systemId !== e.systemId) {
        void refreshBookmarks();
        useUi.getState().set({ banner: { name: e.systemName, band: e.band, security: e.security, owner: e.regionName, at: Date.now() } });
        setTimeout(() => {
          if (Date.now() - (useUi.getState().banner?.at ?? 0) >= 2_900) useUi.getState().set({ banner: null });
        }, 3_000);
      }
    });
    conn.on(MsgType.StationCommandState, (p) => {
      const state = p as StationCommandStatePayload;
      const ui = useUi.getState();
      if (ui.location?.stationId !== state.stationId) return;
      const location = { ...ui.location, stationCommandAvailable: state.available };
      const view = state.active ? 'command' : 'captain';
      world.stationCommandAnchor = state.anchor ?? null;
      if (!state.active && ui.view === 'command') world.clearEntities();
      if (view === ui.view) ui.set({ location });
      else ui.set({ location, view, tactical: state.active, squadrons: [], tacticSkills: [], cmdSelection: [], selectedId: null, contextMenu: null, pending: null });
      if (state.reason === 'noFleet') ui.toast('本星系已无可实时指挥的舰队，已退出驻站指挥', 'info');
      if (state.reason === 'facilityUnavailable') ui.toast('指挥终端已关闭，已退出驻站指挥', 'info');
    });
    conn.on(MsgType.EntitySpawn, (p) => {
      const loc = useUi.getState().location;
      const inSpace = loc != null && loc.stationId == null;
      for (const s of (p as { entities: EntitySnapshot[] }).entities) {
        world.spawn(s);
        if (inSpace && s.kind === 'ship' && s.standing === 'hostile' && s.id !== world.myShipId) {
          useCombatAlerts.getState().triggerEnemyAlert(s.name);
          soundEngine.play('enemy_alert');
        }
      }
    });
    conn.on(MsgType.EntityDespawn, (p) => {
      const ids = (p as { ids: number[] }).ids;
      for (const id of ids) world.remove(id);
      const sel = useUi.getState().selectedId;
      if (sel != null && ids.includes(sel)) useUi.getState().set({ selectedId: null });
    });
    conn.on(MsgType.MotionUpdate, (p) => {
      const m = p as MotionUpdatePayload;
      world.applyMotions(m);
      const me = m.motions.find((x) => x.id === world.myShipId);
      if (me && me.state === 'jumping' && !useUi.getState().jumping) useUi.getState().set({ jumping: true });
    });
    conn.on(MsgType.CombatEvents, (p) => {
      const c = p as CombatEventsPayload;
      world.applyCombat(c.events, c.time);
      const myId = world.myShipId;
      for (const e of c.events) {
        if (e.kind === 'fire') {
          const isMine = e.src === myId;
          const isIncoming = e.dst === myId;
          if (isMine || isIncoming) {
            soundEngine.play(weaponSoundFor(e.weapon), { scale: isMine ? 1 : 0.72 });
            pushDamageFloater(e.dst, e.dmg, e.hit, isIncoming);
            if (e.hit && e.dmg > 0) {
              const targetEnt = world.entities.get(e.dst);
              const shieldLeft = targetEnt?.hp?.shield ?? 0;
              soundEngine.play(shieldLeft > 1 ? 'hit_shield' : 'hit_armor', { scale: isIncoming ? 0.95 : 0.65 });
            }
          }
        } else if (e.kind === 'missileVolley') {
          if (e.src === myId || e.dst === myId) soundEngine.play('fire_missile');
        } else if (e.kind === 'missileHit') {
          const isMine = e.src === myId;
          const isIncoming = e.dst === myId;
          if (isMine || isIncoming) {
            pushDamageFloater(e.dst, e.dmg, e.dmg > 0, isIncoming);
            soundEngine.play('hit_armor', { scale: isIncoming ? 1 : 0.7 });
          }
        } else if (e.kind === 'explode') {
          soundEngine.play('explode', { scale: e.id === myId ? 1.2 : 0.85 });
        } else if (e.kind === 'bounty') {
          useUi.getState().notify('normal', `赏金到账 +${e.amount.toLocaleString()}`);
          soundEngine.play('bounty');
          pushBountyFloater(e.victimId ?? e.shipId, e.amount);
        }
      }
    });
    conn.on(MsgType.ShipState, (p) => {
      const s = p as ShipStatePayload | null;
      if (!s) return;
      world.myShipId = s.shipId;
      useUi.getState().set({ shipState: s, wallet: s.wallet });

      // 锁定完成、被锁定告警、低血量警报与跃迁音效联动
      const doneLocks = s.locks.filter((l) => l.progress >= 1).length;
      if (doneLocks > prevLockDoneCount) soundEngine.play('lock_done');
      prevLockDoneCount = doneLocks;

      const lockedBy = s.lockedByCount ?? 0;
      if (lockedBy > prevLockedBy) soundEngine.play('enemy_alert');
      prevLockedBy = lockedBy;

      const me = world.me();
      const curState = me?.pred.motion.state ?? null;
      if (curState !== prevWarpState) {
        if (curState === 'warpPrep') soundEngine.play('warp_prep');
        else if (curState === 'warping') soundEngine.play('warp_enter');
        else if (prevWarpState === 'warping' && curState != null) soundEngine.play('warp_exit');
        prevWarpState = curState;
      }

      if (s.hpMax.structure > 0 && s.hp.structure / s.hpMax.structure < 0.5) {
        soundEngine.play('alarm_hull');
      } else if (s.hpMax.armor > 0 && s.hp.armor / s.hpMax.armor < 0.35 && s.hp.shield / Math.max(1, s.hpMax.shield) < 0.1) {
        soundEngine.play('alarm_armor');
      } else if (s.hpMax.shield > 0 && s.hp.shield / s.hpMax.shield < 0.3 && s.combatTimerUntil != null) {
        soundEngine.play('alarm_shield');
      }
    });
    conn.on(MsgType.SquadronState, (p) => {
      const s = p as SquadronStatePayload;
      const ui = useUi.getState();
      const cmdSelection = ui.cmdSelection.filter((id) => s.squadrons.some((squad) => squad.id === id && squad.canCommand));
      ui.set({ squadrons: s.squadrons, tacticSkills: s.skills ?? [], skillTime: s.time ?? 0, cmdSelection });
    });
    conn.on(MsgType.ServerNotice,p=>{
      const notice=p as {kind:string;startAt:number;endAt:number};
      if(notice.kind==='maintenance')useMaintenanceNotice.setState({startAt:notice.startAt,endAt:notice.endAt});
    }),
    conn.on(MsgType.Notify, (p) => {
      const n = p as NotifyPayload;
      useUi.getState().notify(n.level, n.text);
    });
    conn.on(MsgType.RouteState, (p) => {
      const r = p as RouteStateUi;
      useUi.getState().set({ route: r });
    });
    conn.on(MsgType.RookieTravelPrompt, (p) => {
      const { gate, band } = p as { gate: number; band: string };
      if (confirmRookieTravel(band)) void req(MsgType.JumpGate, { gate, confirmed: true }).then((result) => {
        if (result.ok) void toggleAutopilot(true);
      });
    });
    conn.on(MsgType.DataChanged, (p) => {
      const d = p as DataChangedPayload;
      if (typeof d.wallet === 'number') useUi.getState().set({ wallet: d.wallet });
      const v = { ...useUi.getState().dataVersion };
      for (const k of d.kinds) v[k] = (v[k] ?? 0) + 1;
      useUi.getState().set({ dataVersion: v });
      if (d.kinds.includes('skills')) void refreshSkills();
    });
    const refreshPve = () => {
      const { dataVersion, set } = useUi.getState();
      set({ dataVersion: { ...dataVersion, pve: dataVersion.pve + 1 } });
    };
    conn.on(MsgType.WorldEventUpdate, refreshPve);
    conn.on(MsgType.MissionUpdate, () => void refreshBookmarks());
    conn.on(MsgType.RaidUpdate, refreshPve);
    conn.on(MsgType.SkillUpdate, (p) => {
      if ((p as { completed?: unknown[] })?.completed?.length) void refreshSkills();
    });
    // M6 推送：玩家势力、外交与战争、攻占、通知中心（窗口按 m6Version 重新拉取；未读数直接写入）
    const bumpM6 = (k: 'nation' | 'war' | 'siege' | 'notify') => {
      const v = { ...useUi.getState().m6Version };
      v[k]++;
      useUi.getState().set({ m6Version: v });
    };
    conn.on(MsgType.NationUpdate, () => bumpM6('nation'));
    conn.on(MsgType.WarUpdate, () => bumpM6('war'));
    conn.on(MsgType.SiegeUpdate, () => bumpM6('siege'));
    conn.on(MsgType.NotificationUpdate, (p) => {
      const u = p as { unread?: number };
      if (typeof u?.unread === 'number') useUi.getState().set({ notifyUnread: u.unread });
      bumpM6('notify');
    });
    let reconnecting=false,generation=0;
    conn.onClose = (reason,code) => {
      useUi.getState().set({phase:'disconnected',disconnectReason:reason});
      if(![1006,1011,4004].includes(code)){generation++;return;}
      if(reconnecting)return;
      const attempt=generation,deadline=Date.now()+30_000;
      reconnecting=true;
      void(async()=>{
        try{
          for(const delay of [1000,2000,4000,8000,8000]){
            await new Promise(resolve=>window.setTimeout(resolve,delay));
            if(attempt!==generation||Date.now()>=deadline||useUi.getState().phase!=='disconnected')return;
            try{await conn.connect();}catch{continue;}
            if(attempt!==generation)return;
            useUi.getState().set({phase:'game',disconnectReason:''});
            void refreshSkills();void loadKeybinds();void refreshBookmarks();
            return;
          }
        }finally{reconnecting=false;}
      })();
    };
  }
  await conn.connect();
  useUi.getState().set({ phase: 'game' });
  void refreshSkills();
  void loadKeybinds();
  void refreshBookmarks();
}

let bookmarkRequest = 0;

export async function refreshBookmarks(): Promise<void> {
  const request = ++bookmarkRequest;
  const { characterId } = useUi.getState();
  const r = await conn.request(MsgType.BookmarkQuery);
  const ui = useUi.getState();
  if (!r.ok || request !== bookmarkRequest || ui.characterId !== characterId) return;
  const bookmarks = r.payload as BookmarkView[];
  ui.set({ bookmarks, selectedBookmarkId: bookmarks.some((b) => b.id === ui.selectedBookmarkId) ? ui.selectedBookmarkId : null });
}

export async function saveBookmark(target?: number): Promise<boolean> {
  const r = await req(MsgType.BookmarkSave, { action: 'create', target });
  if (!r.ok) return false;
  useUi.getState().toast(`已保存书签 · ${(r.payload as BookmarkView).name}`, 'info');
  await refreshBookmarks();
  return true;
}

export async function renameBookmark(id: number, name: string): Promise<boolean> {
  const r = await req(MsgType.BookmarkSave, { action: 'rename', id, name });
  if (r.ok) await refreshBookmarks();
  return r.ok;
}

export async function deleteBookmark(id: number): Promise<void> {
  const r = await req(MsgType.BookmarkDelete, { id });
  if (r.ok) await refreshBookmarks();
}

export const alignBookmark = (id: number) => req(MsgType.BookmarkNavigate, { id, action: 'align' });
export const warpBookmark = (id: number, landing = useUi.getState().warpLanding) => req(MsgType.BookmarkNavigate, { id, action: 'warp', landing });

/** 读取账号保存的键位（KeybindsQuery 760），读到后立即生效。 */
export async function loadKeybinds(): Promise<void> {
  const r = await conn.request(MsgType.KeybindsQuery);
  if (r.ok) useKeybinds.getState().setOverrides((r.payload as KeybindsView).overrides ?? {});
}

/** 保存键位（SaveKeybinds 761，整组替换）。先在本地生效，保存失败时提示并恢复为服务器上的键位。 */
export async function saveKeybinds(overrides: KeybindOverrides): Promise<boolean> {
  const before = useKeybinds.getState().overrides;
  useKeybinds.getState().setOverrides(overrides);
  const r = await req(MsgType.SaveKeybinds, { overrides });
  if (r.ok) useKeybinds.getState().setOverrides((r.payload as KeybindsView).overrides);
  else useKeybinds.getState().setOverrides(before);
  return r.ok;
}

/** 刷新本人技能等级（M4 任务 15：合同上限、装配预览等按真实等级显示） */
export async function refreshSkills(): Promise<void> {
  const r = await conn.request(MsgType.SkillsQuery);
  if (!r.ok) return;
  const v = r.payload as { skills: { key: string; level: number }[]; implants?: {typeKey:string}[] };
  useUi.getState().set({ skillLevels: Object.fromEntries(v.skills.filter((x) => x.level > 0).map((x) => [x.key, x.level])), implantKeys: (v.implants ?? []).map((i) => i.typeKey) });
}
