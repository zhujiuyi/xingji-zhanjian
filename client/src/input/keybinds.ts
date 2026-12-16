import { loadConfigPack } from '@xj/shared/config/pack';
import { useDesktop } from '../state/desktop';
import { rackGroups,rackLayout } from '../game/moduleRack';
import { selectPreset } from '../game/interfaceSettings';
import { renderPos } from '../net/prediction';
import * as act from '../game/actions';
import { toggleWindowKey, topOpenWindow, useUi, type PendingCmd, type WindowKey } from '../state/store';
import { holdActionReleased, moduleActionSlot, resolveKeyAction } from './bindings';
import { world } from '../state/world';
import { applyGroupKey, groupKey } from '../command/selection';
import { clearWaypointQueue } from '../command/waypoints';
import { findNearestEntity } from '../game/autoNav';
import type { CameraController } from '../scene/cameraController';
import { craftShortcut, openTacticalSystems } from '../ui/TacticalSystemsPanel';

export { moduleKeyLabel } from './bindings';

const pack = loadConfigPack();

/** 模块栏两排（《操作与界面设计》2.2）：第一排武器槽，第二排主动槽。 */
export function moduleRows(): { weapon: number[]; active: number[] } {
  const st = useUi.getState().shipState;
  if(!st)return {weapon:[],active:[]};
  const groups=rackGroups(st,rackLayout(st.shipId));
  return {weapon:groups.weapon.map(g=>g[0]),active:groups.active.map(g=>g[0])};
}

/** 进入或退出指挥视角（Tab）。前提：自己身在该星系、不在跃迁中（5.3）。 */
export function toggleCommandView(camera: CameraController): void {
  const ui = useUi.getState();
  if (ui.location?.stationId != null) {
    if (ui.location.stationCommandAvailable) void act.setStationCommand(ui.view !== 'command');
    else ui.toast('本站未提供实时指挥终端', 'info');
    return;
  }
  if (ui.view === 'captain') {
    const me = world.me();
    if (!me || me.pred.motion.state === 'warping') {
      ui.toast('需要身在该星系才能实时指挥');
      return;
    }
    camera.targetBlend = 1;
    frameCommandView(camera, renderPos(me.pred));
    ui.set({ view: 'command', tactical: true });
  } else {
    camera.targetBlend = 0;
    ui.set({ view: 'captain', tactical: false, cmdSelection: [] });
  }
}

export function frameCommandView(camera: CameraController, center: ReturnType<typeof renderPos>): void {
  camera.cmdPan = { x: 0, y: 0, z: 0 };
  // 高度按战场范围自动选择：100 km 内最远舰船距离的 2.2 倍，在 8～200 km 之间
  let far = 0;
  for (const e of world.entities.values()) {
    if (e.snap.kind !== 'ship') continue;
    const d = Math.hypot(e.pred.pos.x - center.x, e.pred.pos.z - center.z);
    if (d < 100_000) far = Math.max(far, d);
  }
  camera.cmdHeight = Math.max(8_000, Math.min(200_000, far * 2.2));
}

let pendingUsed = false;
let lastDigit: { digit: number; at: number } | null = null;

export function markPendingUsed(): void {
  pendingUsed = true;
}

function isTyping(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
}

/** 待命指令（按住 Q/W/E/A/S/D）对应的键位动作。 */
const PENDING_ACTIONS: Record<string, NonNullable<PendingCmd>> = {
  'flight.approach': 'approach',
  'flight.orbit': 'orbit',
  'flight.keepRange': 'keepRange',
  'flight.align': 'align',
  'flight.warp': 'warp',
  'flight.dock': 'dock',
};

/** 全局快捷键（《操作与界面设计》第 9 章）：可改键的动作一律按键位表（设置 → 键位）分发。返回卸载函数。 */
export function installKeybinds(camera: CameraController, focusSquadrons: (ids: number[]) => void): () => void {
  let holding: string | null = null;
  const down = (e: KeyboardEvent) => {
    if (isTyping(e)) return;
    const ui = useUi.getState();
    const code = e.code;
    if (ui.windows.settings && useDesktop.getState().layoutMenu && /^Digit[1-9]$/.test(code) && !e.altKey && !e.ctrlKey && !e.shiftKey) {
      const preset=useDesktop.getState().prefs.presets[Number(code.slice(5))-1];
      if(preset){e.preventDefault();void selectPreset(preset.id);}
      return;
    }
    if (code === 'F10') {
      e.preventDefault();
      ui.set({ devOpen: !ui.devOpen });
      return;
    }
    // 指挥视角的编组键（支持 Ctrl/Alt + 数字 编组、Shift + 数字 追加、数字 选组、双击聚焦）
    const dm = /^Digit([0-9])$/.exec(code);
    if (dm && ui.view === 'command' && !ui.windows.map) {
      e.preventDefault();
      const digit = Number(dm[1]);
      const action = groupKey(digit, { alt: e.altKey || e.ctrlKey, shift: e.shiftKey }, lastDigit, Date.now());
      lastDigit = { digit, at: Date.now() };
      const alive = new Set(ui.squadrons.map((s) => s.id));
      const r = applyGroupKey(action, ui.groups, ui.cmdSelection, alive);
      ui.set({ groups: r.groups, cmdSelection: r.selection });
      if (action.kind === 'select' && action.focus) focusSquadrons(r.selection);
      return;
    }
    // 指挥模式 RTS 经典快捷键：S 停船、H 原地坚守、A 攻击选中/最近敌舰
    if (ui.view === 'command' && !ui.windows.map && !e.ctrlKey && !e.altKey && !e.shiftKey && ui.cmdSelection.length) {
      if (code === 'KeyS') {
        e.preventDefault();
        clearWaypointQueue(ui.cmdSelection);
        void act.commandOrder(ui.cmdSelection, { kind: 'idle' });
        return;
      }
      if (code === 'KeyH') {
        e.preventDefault();
        clearWaypointQueue(ui.cmdSelection);
        void act.setStance(ui.cmdSelection, 'cautious');
        void act.commandOrder(ui.cmdSelection, { kind: 'idle' });
        return;
      }
      if (code === 'KeyA') {
        e.preventDefault();
        const selEnt = ui.selectedId != null ? world.entities.get(ui.selectedId) : null;
        const target =
          selEnt && selEnt.snap.standing === 'hostile'
            ? selEnt
            : findNearestEntity((ent) => ent.snap.standing === 'hostile' && (ent.snap.kind === 'ship' || ent.snap.kind === 'structure'));
        if (target) {
          clearWaypointQueue(ui.cmdSelection);
          void act.commandOrder(ui.cmdSelection, { kind: 'attack', targetId: target.snap.id });
        } else {
          ui.toast('附近未发现敌对目标', 'info');
        }
        return;
      }
    }
    const id = resolveKeyAction(e, { mapOpen: !!ui.windows.map, view: ui.view });
    if(id==='global.layouts'){
      e.preventDefault();useDesktop.setState({layoutMenu:true});ui.set({windows:{...ui.windows,settings:true}});return;
    }
    if(id?.startsWith('global.layout')){
      const preset=useDesktop.getState().prefs.presets[Number(id.slice('global.layout'.length))-1];
      if(preset){e.preventDefault();void selectPreset(preset.id);}return;
    }
    if (!id) return;
    e.preventDefault();
    runAction(id, e, camera);
  };
  const runAction = (id: string, e: KeyboardEvent, cam: CameraController) => {
    const ui = useUi.getState();
    const w = ui.windows;
    const sel = ui.selectedId;
    if (id.startsWith('window.')) {
      const key = id.slice(7);
      if (key === 'map' || key === 'strategic') {
        const m = key === 'map' ? 'nav' : 'strategic';
        ui.set({ windows: { ...w, map: w.map === m ? null : m } });
      } else toggleWindowKey(key as WindowKey);
      return;
    }
    const slot = moduleActionSlot(id);
    if (slot) {
      const rows = moduleRows();
      const s = rows[slot.row][slot.index];
      if (s != null) {
        const module = ui.shipState?.modules.find((entry) => entry.slot === s);
        if (module && pack.modules[module.key]?.family === 'phaseBlink') openTacticalSystems();
        else act.toggleModule(s);
      }
      return;
    }
    if (PENDING_ACTIONS[id]) {
      if (e.repeat) return;
      pendingUsed = false;
      holding = id;
      ui.set({ pending: PENDING_ACTIONS[id] });
      return;
    }
    switch (id) {
      case 'global.commandView':
        if (!e.repeat) toggleCommandView(cam);
        break;
      case 'global.hideUi':
        ui.set({ hideUi: !ui.hideUi });
        break;
      case 'flight.stop':
        void act.stop();
        break;
      case 'flight.speedUp':
        void act.setSpeed(Math.min(1, (ui.shipState?.speedFrac ?? 1) + 0.1));
        break;
      case 'flight.speedDown':
        void act.setSpeed(Math.max(0, (ui.shipState?.speedFrac ?? 1) - 0.1));
        break;
      case 'flight.speedFull':
        void act.setSpeed(1);
        break;
      case 'flight.autopilot':
        if (ui.route.destination != null) void act.toggleAutopilot(!ui.route.autopilot);
        else ui.toast('先在星图里设定目的地', 'info');
        break;
      case 'flight.bookmark':
        if (!e.repeat && ui.location?.stationId === null) void act.saveBookmark();
        break;
      case 'target.lock':
        if (sel != null) void act.lock(sel);
        break;
      case 'drone.attack':
        void craftShortcut('attack');
        break;
      case 'drone.follow':
        void craftShortcut('follow');
        break;
      case 'drone.recall':
        void craftShortcut('recall');
        break;
      case 'drone.launch':
        void craftShortcut('launch');
        break;
      case 'fleet.focusMyTarget':
        void act.quickOrder('focusMyTarget');
        break;
      case 'fleet.followMe':
        void act.quickOrder('followMe');
        break;
      case 'view.tactical':
        if (ui.view === 'captain') ui.set({ tactical: !ui.tactical });
        break;
      case 'camera.reset':
        cam.reset();
        break;
      case 'camera.track': {
        cam.trackId = cam.trackId == null && sel != null && sel !== world.myShipId && world.entities.has(sel) ? sel : null;
        break;
      }
      case 'captain.cancel': {
        // 9.1：先关右键菜单 / 取消待命 / 清空选择；都没有时关最上层窗口；窗口也都关了就打开设置（系统菜单）
        if (ui.contextMenu || ui.pending || ui.cmdSelection.length) {
          ui.set({ contextMenu: null, pending: null, cmdSelection: [] });
          break;
        }
        toggleWindowKey(topOpenWindow() ?? 'settings');
        break;
      }
      case 'command.recenter':
        cam.cmdPan = { x: 0, y: 0, z: 0 };
        break;
    }
  };
  const up = (e: KeyboardEvent) => {
    const ui = useUi.getState();
    if (holding && holdActionReleased(e.code, holding)) {
      const cmd = PENDING_ACTIONS[holding];
      holding = null;
      if (ui.pending === cmd) {
        // 松开按键时没点任何对象 → 作用于当前选中项
        if (!pendingUsed && ui.selectedId != null) act.runPending(ui.pending, ui.selectedId);
        if (!pendingUsed && ui.selectedBookmarkId != null) {
          if (ui.pending === 'align') void act.alignBookmark(ui.selectedBookmarkId);
          if (ui.pending === 'warp') void act.warpBookmark(ui.selectedBookmarkId);
        }
        ui.set({ pending: null });
      }
    }
  };
  window.addEventListener('keydown', down);
  window.addEventListener('keyup', up);
  return () => {
    window.removeEventListener('keydown', down);
    window.removeEventListener('keyup', up);
  };
}
