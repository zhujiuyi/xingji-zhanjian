import { loadConfigPack } from '@xj/shared/config/pack';
import { renderPos } from '../net/prediction';
import * as act from '../game/actions';
import { toggleWindowKey, useUi, windowForAltKey } from '../state/store';
import { world } from '../state/world';
import { applyGroupKey, groupKey } from '../command/selection';
import type { CameraController } from '../scene/cameraController';
import { PENDING_KEYS } from './clickAction';
import { craftShortcut, openTacticalSystems } from '../ui/TacticalSystemsPanel';

const pack = loadConfigPack();

/** 模块栏两排（《操作与界面设计》2.2）：第一排武器槽，第二排主动槽。 */
export function moduleRows(): { weapon: number[]; active: number[] } {
  const st = useUi.getState().shipState;
  const weapon: number[] = [];
  const active: number[] = [];
  for (const m of st?.modules ?? []) {
    const t = pack.modules[m.key];
    if (!t) continue;
    if (t.slotType === 'weapon') weapon.push(m.slot);
    else active.push(m.slot);
  }
  return { weapon, active };
}

/** 进入或退出指挥视角（Tab）。前提：自己身在该星系、不在跃迁中（5.3）。 */
export function toggleCommandView(camera: CameraController): void {
  const ui = useUi.getState();
  if (ui.view === 'captain') {
    const me = world.me();
    if (!me || me.pred.motion.state === 'warping') {
      ui.toast('需要身在该星系才能实时指挥');
      return;
    }
    camera.targetBlend = 1;
    camera.cmdPan = { x: 0, y: 0, z: 0 };
    // 高度按战场范围自动选择：100 km 内最远舰船距离的 2.2 倍，在 8～200 km 之间
    const c = renderPos(me.pred);
    let far = 0;
    for (const e of world.entities.values()) {
      if (e.snap.kind !== 'ship') continue;
      const d = Math.hypot(e.pred.pos.x - c.x, e.pred.pos.z - c.z);
      if (d < 100_000) far = Math.max(far, d);
    }
    camera.cmdHeight = Math.max(8_000, Math.min(200_000, far * 2.2));
    ui.set({ view: 'command', tactical: true });
  } else {
    camera.targetBlend = 0;
    ui.set({ view: 'captain', tactical: false, cmdSelection: [] });
  }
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

/** 全局快捷键（《操作与界面设计》第 9 章的 M0 部分）。返回卸载函数。 */
export function installKeybinds(camera: CameraController, focusSquadrons: (ids: number[]) => void): () => void {
  const down = (e: KeyboardEvent) => {
    if (isTyping(e)) return;
    const ui = useUi.getState();
    const code = e.code;
    if (ui.windows.map && !e.altKey) return; // 地图打开时快捷键交给地图
    // F1～F8：模块
    const fm = /^F([1-8])$/.exec(code);
    if (fm) {
      e.preventDefault();
      const rows = moduleRows();
      const row = e.shiftKey ? rows.active : rows.weapon;
      const slot = row[Number(fm[1]) - 1];
      if (slot != null) {
        const module = ui.shipState?.modules.find((entry) => entry.slot === slot);
        if (module && pack.modules[module.key]?.family === 'phaseBlink') openTacticalSystems();
        else act.toggleModule(slot);
      }
      return;
    }
    if (code === 'F10') {
      e.preventDefault();
      ui.set({ devOpen: !ui.devOpen });
      return;
    }
    if (code === 'Tab') {
      e.preventDefault();
      toggleCommandView(camera);
      return;
    }
    if (e.ctrlKey && e.shiftKey && code === 'KeyU') {
      e.preventDefault();
      ui.set({ hideUi: !ui.hideUi });
      return;
    }
    // 指挥视角的编组键
    const dm = /^Digit([0-9])$/.exec(code);
    if (dm && ui.view === 'command') {
      e.preventDefault();
      const digit = Number(dm[1]);
      const action = groupKey(digit, { alt: e.altKey, shift: e.shiftKey }, lastDigit, Date.now());
      lastDigit = { digit, at: Date.now() };
      const alive = new Set(ui.squadrons.map((s) => s.id));
      const r = applyGroupKey(action, ui.groups, ui.cmdSelection, alive);
      ui.set({ groups: r.groups, cmdSelection: r.selection });
      if (action.kind === 'select' && action.focus) focusSquadrons(r.selection);
      return;
    }
    // 侧边主菜单快捷键（《操作与界面设计》3.8）
    if (e.altKey && !e.ctrlKey) {
      const w = ui.windows;
      const win = windowForAltKey(code);
      if (win) {
        e.preventDefault();
        toggleWindowKey(win);
        return;
      }
      const map: Record<string, () => void> = {
        KeyM: () => ui.set({ windows: { ...w, map: w.map === 'nav' ? null : 'nav' } }),
        KeyB: () => ui.set({ windows: { ...w, map: w.map === 'strategic' ? null : 'strategic' } }),
      };
      if (map[code]) {
        e.preventDefault();
        map[code]();
        return;
      }
    }
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (ui.windows.map) return; // 地图打开时，飞行快捷键交给地图
    if (PENDING_KEYS[code] && !e.repeat) {
      pendingUsed = false;
      ui.set({ pending: PENDING_KEYS[code] });
      return;
    }
    const sel = ui.selectedId;
    switch (code) {
      case 'KeyX':
        void act.stop();
        break;
      case 'Equal':
        void act.setSpeed(e.shiftKey ? 1 : Math.min(1, (ui.shipState?.speedFrac ?? 1) + 0.1));
        break;
      case 'Minus':
        void act.setSpeed(Math.max(0, (ui.shipState?.speedFrac ?? 1) - 0.1));
        break;
      case 'KeyR':
        if (e.shiftKey) void craftShortcut('recall');
        else if (sel != null) void act.lock(sel);
        break;
      case 'KeyF':
        void craftShortcut(e.shiftKey ? 'follow' : 'attack');
        break;
      case 'KeyL':
        if (e.shiftKey) void craftShortcut('launch');
        break;
      case 'KeyG':
        void act.quickOrder(e.shiftKey ? 'followMe' : 'focusMyTarget');
        break;
      case 'KeyT':
        if (ui.view === 'captain') ui.set({ tactical: !ui.tactical });
        break;
      case 'Home':
        camera.reset();
        camera.trackWorld = null;
        break;
      case 'KeyC': {
        if (camera.trackWorld) camera.trackWorld = null;
        else if (sel != null && world.entities.get(sel)) camera.trackWorld = renderPos(world.entities.get(sel)!.pred);
        trackId = camera.trackWorld ? sel : null;
        break;
      }
      case 'KeyP':
        if (ui.route.destination != null) void act.toggleAutopilot(!ui.route.autopilot);
        else ui.toast('先在星图里设定目的地', 'info');
        break;
      case 'Escape':
        ui.set({ contextMenu: null, pending: null, cmdSelection: [] });
        break;
    }
  };
  const up = (e: KeyboardEvent) => {
    const ui = useUi.getState();
    if (PENDING_KEYS[e.code] && ui.pending === PENDING_KEYS[e.code]) {
      // 松开按键时没点任何对象 → 作用于当前选中项
      if (!pendingUsed && ui.selectedId != null) act.runPending(ui.pending, ui.selectedId);
      ui.set({ pending: null });
    }
  };
  window.addEventListener('keydown', down);
  window.addEventListener('keyup', up);
  return () => {
    window.removeEventListener('keydown', down);
    window.removeEventListener('keyup', up);
  };
}

/** C 键跟踪的目标编号（每帧更新跟踪位置）。 */
export let trackId: number | null = null;
