import { useEffect, useRef } from 'react';
import { add, len, scale, sub, type Vec3 } from '@xj/shared/math/vec3';
import { renderPos } from '../net/prediction';
import * as act from '../game/actions';
import { warpFlight } from '../game/warpFlight';
import { defaultFlightAction } from '../game/flightDisplay';
import { useDesktop } from '../state/desktop';
import { MsgType } from '@xj/shared/protocol/messages';
import { useUi } from '../state/store';
import { world } from '../state/world';
import { boxSelect, pickMarker, sameTypeOnScreen, toggle } from '../command/selection';
import { resolveClick } from '../input/clickAction';
import { frameCommandView, installKeybinds, markPendingUsed } from '../input/keybinds';
import { installAsteroidUpdates } from './asteroids';
import { CameraController, warpArrivedAtBelt } from './cameraController';
import { Overlay } from './overlay';
import { SpaceScene } from './spaceScene';
import { FpsProbe, useGraphics } from './graphicsQuality';
import { hangar } from '../ui/station/hangarScene';
import { mapRuntime } from '../map/mapScene';
import { advanceWaypointQueues, clearWaypointQueue, setWaypointQueue } from '../command/waypoints';
import { pushCommandPing, useCmdMode } from '../command/feedback';

/** 全局可用：其他组件（右键菜单、开发面板）读取帧率、渲染后端等。 */
export const view: { scene: SpaceScene | null; camera: CameraController; overlay: Overlay | null } = {
  scene: null,
  camera: new CameraController(),
  overlay: null,
};

export function focusSquadrons(ids: number[]): void {
  const center = world.commandCenter();
  if (!center) return;
  const ships = useUi.getState().squadrons.filter((s) => ids.includes(s.id))
    .flatMap((s) => s.shipIds)
    .map((id) => world.entities.get(id))
    .filter((e) => e != null);
  if (!ships.length) return;
  const sum = ships.reduce((pos, ship) => add(pos, renderPos(ship.pred)), { x: 0, y: 0, z: 0 });
  view.camera.cmdPan = sub(scale(sum, 1 / ships.length), center);
}

/** 指挥战术小地图点击：将指挥相机平移到相对中心偏移位置。 */
export function panCommandCamera(offset: Vec3): void {
  view.camera.cmdPan = { x: offset.x, y: view.camera.cmdPan.y, z: offset.z };
}

/** 指挥战术小地图右键下令：命令当前选中中队前往目标点（若点位附近有敌舰则自动集火）。 */
export function orderCommandToWorld(worldPos: Vec3, appendQueue = false): void {
  const ui = useUi.getState();
  const sel = ui.cmdSelection;
  if (!sel.length) {
    ui.toast('请先选中我方中队（或按 F2 全选）', 'info');
    return;
  }
  // 检查落点 8 km 内是否有敌对单位，有则自动集火
  let foeId: number | null = null;
  let foePos: Vec3 | null = null;
  let bestSq = 8_000 * 8_000;
  for (const ent of world.entities.values()) {
    if (ent.snap.standing !== 'hostile' || (ent.snap.kind !== 'ship' && ent.snap.kind !== 'structure')) continue;
    const ep = ent.snap.kind === 'ship' ? renderPos(ent.pred) : ent.snap.motion.pos;
    const dx = ep.x - worldPos.x;
    const dz = ep.z - worldPos.z;
    const dSq = dx * dx + dz * dz;
    if (dSq < bestSq) {
      bestSq = dSq;
      foeId = ent.snap.id;
      foePos = ep;
    }
  }
  if (foeId != null && foePos) {
    clearWaypointQueue(sel);
    pushCommandPing('attack', foePos, '集火');
    void act.commandOrder(sel, { kind: 'attack', targetId: foeId });
    return;
  }
  const { immediate } = setWaypointQueue(sel, worldPos, appendQueue);
  pushCommandPing('move', worldPos, appendQueue ? '追加航点' : '行军');
  if (immediate.length) void act.commandOrder(immediate, { kind: 'moveTo', pos: worldPos });
}

/** 3D 画面 + 2D 标记层 + 鼠标操作。 */
export function GameView() {
  const glRef = useRef<HTMLCanvasElement>(null);
  const uiRef = useRef<HTMLCanvasElement>(null);
  const preference = useGraphics(s => s.preference);

  useEffect(() => {
    installAsteroidUpdates();
    const gl = glRef.current!;
    const ov = uiRef.current!;
    const scene = new SpaceScene(gl, world);
    const overlay = new Overlay(ov);
    const camera = view.camera;
    let hitAt=-Infinity;
    const stopHits=world.onCombat(events=>{
      if(events.some(e=>(e.kind==='missileHit'||e.kind==='fire')&&e.dst===world.myShipId&&e.dmg>0))hitAt=performance.now();
    });
    view.scene = scene;
    view.overlay = overlay;
    let raf = 0;
    let alive = true;
    let skyName = '';
    let last = performance.now();
    let lastWpTick = 0;
    let frames = 0;
    let workMs = 0;
    let fpsAt = last;
    let tickAt = last;
    let lastCenter: Vec3 = { x: 0, y: 0, z: 0 };
    let lastStationAnchor: Vec3 | null = null;
    let framedShip = -1;
    let shipLength = 0;
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    // 跃迁到小行星带后镜头转向带中心（M2 观察）
    let wasWarping = false;
    let warpTarget: number | null = null;
    // 自动画质：进入太空后实测帧率，太低时降一档
    const probe = new FpsProbe();

    // 鼠标状态
    let drag: { button: number; x: number; y: number; moved: boolean } | null = null;
    let box: { x0: number; y0: number; x1: number; y1: number } | null = null;

    const resize = () => {
      scene.resize(gl.clientWidth, gl.clientHeight);
    };

    const unbind = installKeybinds(camera, focusSquadrons);
    const inHangar = () => world.dockedStationId != null && useUi.getState().view !== 'command';

    let overlayCleared = true;
    const navKeys = new Set<string>();
    const onNavDown = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.code === 'ArrowUp' || e.code === 'ArrowDown' || e.code === 'ArrowLeft' || e.code === 'ArrowRight') navKeys.add(e.code);
    };
    const onNavUp = (e: KeyboardEvent) => { navKeys.delete(e.code); };
    const onBlur = () => { navKeys.clear(); };
    window.addEventListener('keydown', onNavDown);
    window.addEventListener('keyup', onNavUp);
    window.addEventListener('blur', onBlur);
    const onVis = () => {
      if (!document.hidden) last = performance.now();
    };
    document.addEventListener('visibilitychange', onVis);

    const frame = () => {
      if (!alive) return;
      if (document.hidden) {
        raf = requestAnimationFrame(frame);
        return;
      }
      const now = performance.now();
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      const ui = useUi.getState();
      const mapOpen = ui.windows.map != null;
      const hangarActive = inHangar();
      // 停靠在机库且非指挥视角时无需推进全星系舰船预测
      if (!hangarActive) world.frame(dt);
      camera.targetBlend = ui.view === 'command' ? 1 : 0;
      if (!hangarActive) {
        // 指挥视角方向键平滑平移镜头
        if (ui.view === 'command' && !mapOpen && navKeys.size) {
          const step = 620 * dt;
          const dx = (navKeys.has('ArrowLeft') ? step : 0) - (navKeys.has('ArrowRight') ? step : 0);
          const dy = (navKeys.has('ArrowUp') ? step : 0) - (navKeys.has('ArrowDown') ? step : 0);
          if (dx || dy) camera.pan(dx, dy);
        }
        camera.update(dt);
      }
      if (world.skybox && world.skybox !== skyName) {
        skyName = world.skybox;
        scene.setSkybox(skyName);
      }
      const me = world.me();
      const prefs = useDesktop.getState().prefs;
      const reduced = !!prefs.reducedMotion || reduceMotion.matches;
      if (me) {
        lastCenter = renderPos(me.pred);
        if (framedShip !== me.snap.id || shipLength !== me.snap.radius * 2) {
          framedShip = me.snap.id;
          shipLength = me.snap.radius * 2;
          camera.setShipLength(shipLength);
        }
        const m = me.pred.motion;
        const warping = m.state === 'warping';
        if (m.cmd.kind === 'warp') warpTarget = 'target' in m.cmd ? m.cmd.target : null;
        const belt = warpArrivedAtBelt(wasWarping, warping, warpTarget, (id) => world.entities.get(id)?.snap.celestial === 'asteroidBelt');
        if (belt != null && !reduced && camera.allowArrivalAim) {
          const b = world.entities.get(belt);
          if (b) camera.faceDirection(sub(renderPos(b.pred), lastCenter));
        }
        if (!warping && m.state !== 'warpPrep') warpTarget = null;
        wasWarping = warping;
      }
      const tracked = camera.trackId != null ? world.entities.get(camera.trackId) : null;
      if (!tracked) camera.trackId = null;
      const stationAnchor = world.stationCommandAnchor;
      if (stationAnchor) {
        lastCenter = stationAnchor;
        if (lastStationAnchor !== stationAnchor && world.entities.size) {
          frameCommandView(camera, stationAnchor);
          lastStationAnchor = stationAnchor;
        }
      } else lastStationAnchor = null;
      // 地图（M1 工程决定 21）：全屏时只画地图场景；缩回时先画太空 / 机库，再用 scissor 视口叠画地图
      if (mapOpen && mapRuntime.isFullscreen()) {
        mapRuntime.render(scene.renderer, gl, dt);
        if (!overlayCleared) {
          overlay.clear();
          overlayCleared = true;
        }
        probe.reset();
        countFrame(now, ui, true);
        raf = requestAnimationFrame(frame);
        return;
      }
      // 停靠时显示空间站机库。
      if (hangarActive) {
        hangar.render(scene.renderer, gl.clientWidth, gl.clientHeight, dt);
        if (!overlayCleared) {
          overlay.clear();
          overlayCleared = true;
        }
        probe.reset();
        if (mapOpen) mapRuntime.render(scene.renderer, gl, dt);
        countFrame(now, ui, true);
        raf = requestAnimationFrame(frame);
        return;
      }
      overlayCleared = false;
      const m = me?.pred.motion;
      const flight = m?.state === 'warping' && m.warp ? warpFlight(m.warp, world.serverNow()) : null;
      const attitude = me && scene.ships.attitude(me.snap.id);
      if (attitude && me && !flight && !reduced) camera.followHeading(attitude, len(me.pred.vel) > 2);
      // 在航道收束前就转向矿带，避免先回到出发角度、落地后又掉头。
      if (flight?.stage === '减速' && !reduced && camera.allowArrivalAim && warpTarget != null &&
          world.entities.get(warpTarget)?.snap.celestial === 'asteroidBelt' && !camera.aim) {
        camera.faceDirection(flight.direction);
      }
      const pose = camera.pose(lastCenter, reduced ? null : flight, tracked ? renderPos(tracked.pred) : null);
      const strength=Math.max(0,1-(now-hitAt)/260);
      if (strength && prefs.shake !== false && !reduced && !flight) {
        const size=Math.min(100,camera.dist*.004)*strength;
        pose.pos=add(pose.pos,{x:Math.sin(now*.074)*size,y:Math.cos(now*.081)*size*.6,z:0});
      }
      scene.render(pose.pos, pose.look, pose.up, dt, flight, reduced);
      overlay.draw(scene, world, {
        selectedId: ui.selectedId,
        locks: ui.shipState?.locks ?? [],
        activeTarget: ui.shipState?.activeTarget ?? null,
        command: ui.view === 'command' && camera.blend > 0.6,
        tactical: ui.tactical,
        squadrons: ui.squadrons,
        cmdSelection: ui.cmdSelection,
        box,
        myCharId: world.myCharId,
      });
      if (mapOpen) mapRuntime.render(scene.renderer, gl, dt);
      if (ui.view === 'command' && now - lastWpTick >= 250) {
        lastWpTick = now;
        const nexts = advanceWaypointQueues(ui.squadrons, (sq) => {
          const ents = sq.shipIds.map((id) => world.entities.get(id)).filter((e): e is NonNullable<typeof e> => !!e);
          if (!ents.length) return null;
          let avg: Vec3 = { x: 0, y: 0, z: 0 };
          for (const e of ents) avg = add(avg, renderPos(e.pred));
          return scale(avg, 1 / ents.length);
        });
        for (const n of nexts) void act.commandOrder([n.squadId], { kind: 'moveTo', pos: n.nextPos });
      }
      if (!useGraphics.getState().probed && document.visibilityState === 'visible') {
        const fps = probe.sample(now);
        if (fps != null) useGraphics.getState().reportFps(fps);
      }
      countFrame(now, ui);
      raf = requestAnimationFrame(frame);
    };

    /** 帧率、主线程耗时和界面节拍。 */
    const countFrame = (now: number, ui: ReturnType<typeof useUi.getState>, lowFreq = false) => {
      frames++;
      workMs += performance.now() - now;
      if (now - fpsAt > 1000) {
        ui.set({ fps: Math.round((frames * 1000) / (now - fpsAt)), frameMs: Math.round((workMs / frames) * 10) / 10 });
        frames = 0;
        workMs = 0;
        fpsAt = now;
      }
      const tickInterval = lowFreq ? 1000 : 250;
      if (now - tickAt > tickInterval) {
        tickAt = now;
        ui.set({ tick: ui.tick + 1 });
      }
    };

    const local = (e: MouseEvent) => {
      const r = ov.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    const onDown = (e: PointerEvent) => {
      const p = local(e);
      overlay.pointer=null;
      useUi.getState().set({ contextMenu: null });
      drag = { button: e.button, x: p.x, y: p.y, moved: false };
      ov.setPointerCapture(e.pointerId);
    };
    const onMove = (e: PointerEvent) => {
      if (!drag) {overlay.pointer=local(e);return;}
      const p = local(e);
      const dx = p.x - drag.x;
      const dy = p.y - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      if (inHangar()) {
        if (drag.button === 0) hangar.rotate(e.movementX, e.movementY);
        return;
      }
      const ui = useUi.getState();
      if (drag.button === 0) {
        if (ui.view === 'command') {
          if (e.altKey) camera.pan(e.movementX, e.movementY);
          else box = { x0: drag.x, y0: drag.y, x1: p.x, y1: p.y };
        } else camera.rotate(e.movementX, e.movementY);
      } else if (drag.button === 1) {
        if (ui.view === 'command') camera.pan(e.movementX, e.movementY);
        else camera.rotate(e.movementX, e.movementY);
      } else if (drag.button === 2 && ui.view === 'command') {
        // 指挥视角按住右键拖拽即可平滑平移战术镜头（轻点右键仍为下达 RTS 指令）
        camera.pan(e.movementX, e.movementY);
      }
    };
    const onUp = (e: PointerEvent) => {
      const d = drag;
      drag = null;
      ov.releasePointerCapture(e.pointerId);
      if (!d || inHangar()) {
        box = null;
        return;
      }
      const p = local(e);
      const ui = useUi.getState();
      if (ui.view === 'command') {
        const cmdMode = useCmdMode.getState().mode;
        if (d.button === 0 && box) {
          const ids = boxSelect(overlay.squadMarkers, box);
          ui.set({ cmdSelection: e.shiftKey ? [...new Set([...ui.cmdSelection, ...ids])] : ids });
          box = null;
          return;
        }
        if (d.button === 0 && !d.moved) {
          if (cmdMode) {
            // 左键点选指令模式（先点「集火」或「移动」按钮，再左键点战场）
            useCmdMode.getState().setMode(null);
            commandRightClick(p.x, p.y, e.shiftKey, cmdMode);
            return;
          }
          const m = pickMarker(overlay.squadMarkers, p.x, p.y);
          if (m?.own) ui.set({ cmdSelection: e.shiftKey ? toggle(ui.cmdSelection, m.id) : [m.id] });
          else if (!e.shiftKey) {
            const hit = overlay.pick(p.x, p.y);
            if (hit != null) ui.set({ selectedId: hit });
            else ui.set({ cmdSelection: [] });
          }
          return;
        }
        if (d.button === 2 && !d.moved) {
          if (cmdMode) {
            useCmdMode.getState().setMode(null);
            return;
          }
          commandRightClick(p.x, p.y, e.shiftKey);
        }
        return;
      }
      if (d.moved) return;
      if (d.button === 0) {
        const hit = overlay.pick(p.x, p.y);
        const a = resolveClick({ pending: ui.pending, ctrl: e.ctrlKey, shift: e.shiftKey }, hit);
        if (a.kind === 'pending') {
          markPendingUsed();
          act.runPending(a.cmd, a.id);
        } else if (a.kind === 'lock') void act.lock(a.id);
        else if (a.kind === 'unlock') void act.unlock(a.id);
        else if (a.kind === 'select') {
          ui.set({ selectedId: a.id });
          // 单击已锁定的目标：设为当前目标
          if (ui.shipState?.locks.some((l) => l.targetId === a.id && l.progress >= 1)) void act.setActiveTarget(a.id);
        }
      } else if (d.button === 2) {
        const hits=overlay.pickAll(p.x,p.y);
        ui.set({ contextMenu: { x: e.clientX, y: e.clientY, entityId:hits.length===1?hits[0]:null,candidates:hits.length>1?hits:undefined } });
      }
    };

    /** 指挥视角下令：空地 = 移动（Shift 追加路径队列）；敌方 = 攻击；我方 = 跟随，并立即播放落点波纹反馈。 */
    const commandRightClick = (x: number, y: number, appendQueue = false, forceMode: 'attack' | 'move' | null = null) => {
      const ui = useUi.getState();
      const sel = ui.cmdSelection;
      if (!sel.length) {
        ui.toast('请先左键/拖框选中我方中队，或按 F2 全选', 'info');
        return;
      }
      const m = forceMode === 'move' ? null : pickMarker(overlay.squadMarkers, x, y);
      const hit = forceMode === 'move' ? null : overlay.pick(x, y);
      if (m && !m.own) {
        const sq = ui.squadrons.find((s) => s.id === m.id);
        const target = sq?.shipIds[0];
        if (target != null) {
          const ent = world.entities.get(target);
          if (ent) pushCommandPing('attack', renderPos(ent.pred), '集火');
          clearWaypointQueue(sel);
          void act.commandOrder(sel, { kind: 'attack', targetId: target });
        }
        return;
      }
      if (hit != null) {
        const ent = world.entities.get(hit);
        if (ent?.snap.kind === 'ship') {
          const kind = ent.snap.standing === 'hostile' ? 'attack' : 'follow';
          pushCommandPing(kind, renderPos(ent.pred), kind === 'attack' ? '集火' : '跟随');
          clearWaypointQueue(sel);
          void act.commandOrder(sel, kind === 'attack' ? { kind: 'attack', targetId: hit } : { kind: 'follow', shipId: hit });
          return;
        }
        if (ent?.snap.kind === 'structure' && ent.snap.standing === 'hostile') {
          pushCommandPing('attack', ent.snap.motion.pos, '强攻建筑');
          clearWaypointQueue(sel);
          void act.commandOrder(sel, { kind: 'attack', targetId: hit });
          return;
        }
      }
      if (m?.own) {
        const sq = ui.squadrons.find((s) => s.id === m.id);
        const leader = sq?.shipIds[0];
        if (leader != null) {
          const ent = world.entities.get(leader);
          if (ent) pushCommandPing('follow', renderPos(ent.pred), '编队跟随');
          clearWaypointQueue(sel);
          void act.commandOrder(sel, { kind: 'follow', shipId: leader });
        }
        return;
      }
      // 空地：射线与当前战术镜头中心所在水平面的交点
      const center = world.commandCenter();
      if (!center || !view.scene) return;
      const dir = view.scene.rayDir(x, y, ov.clientWidth, ov.clientHeight);
      const cam = view.scene.camWorld;
      const planeY = center.y + camera.cmdPan.y;
      if (Math.abs(dir.y) < 1e-4) return;
      const t = (planeY - cam.y) / dir.y;
      if (t <= 0) return;
      const pos = add(cam, scale(dir, t));
      if (forceMode === 'attack') {
        // 攻击模式点空地：自动寻找落点 30km 内最近敌舰，没有则转为移动
        let bestId: number | null = null;
        let bestPos: Vec3 | null = null;
        let bestSq = 30_000 * 30_000;
        for (const ent of world.entities.values()) {
          if (ent.snap.standing !== 'hostile' || (ent.snap.kind !== 'ship' && ent.snap.kind !== 'structure')) continue;
          const ep = ent.snap.kind === 'ship' ? renderPos(ent.pred) : ent.snap.motion.pos;
          const dSq = (ep.x - pos.x) ** 2 + (ep.z - pos.z) ** 2;
          if (dSq < bestSq) { bestSq = dSq; bestId = ent.snap.id; bestPos = ep; }
        }
        if (bestId != null && bestPos) {
          pushCommandPing('attack', bestPos, '集火');
          clearWaypointQueue(sel);
          void act.commandOrder(sel, { kind: 'attack', targetId: bestId });
          return;
        }
      }
      pushCommandPing('move', pos, appendQueue ? '追加航点' : '行军');
      const { immediate } = setWaypointQueue(sel, pos, appendQueue);
      if (immediate.length) void act.commandOrder(immediate, { kind: 'moveTo', pos });
    };

    const onDbl = (e: MouseEvent) => {
      if (inHangar()) return;
      const p = local(e);
      const ui = useUi.getState();
      if (ui.view === 'command') {
        const m = pickMarker(overlay.squadMarkers, p.x, p.y);
        if (m?.own) ui.set({ cmdSelection: sameTypeOnScreen(overlay.squadMarkers, m, ov.clientWidth, ov.clientHeight) });
        return;
      }
      const hit = overlay.pick(p.x, p.y);
      if(hit!=null){
        const action=defaultFlightAction(hit);
        if(action==='warp')void act.warpTo(hit,0);
        else if(action==='approach')void act.approach(hit);
        return;
      }
      // 双击太空空白处：朝该方向飞（1.1）
      const dir = scene.rayDir(p.x, p.y, ov.clientWidth, ov.clientHeight);
      if (len(dir) > 0) void act.moveDirection(dir);
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (inHangar()) hangar.zoom(e.deltaY);
      else camera.zoom(e.deltaY);
    };
    const onCtx = (e: MouseEvent) => e.preventDefault();
    const onLeave = ()=>{overlay.pointer=null;};

    ov.addEventListener('pointerdown', onDown);
    ov.addEventListener('pointermove', onMove);
    ov.addEventListener('pointerleave', onLeave);
    ov.addEventListener('pointerup', onUp);
    ov.addEventListener('dblclick', onDbl);
    ov.addEventListener('wheel', onWheel, { passive: false });
    ov.addEventListener('contextmenu', onCtx);
    window.addEventListener('resize', resize);

    void scene.init().then(() => {
      if (!alive) return;
      resize();
      raf = requestAnimationFrame(frame);
    });

    return () => {
      stopHits();
      alive = false;
      cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onNavDown);
      window.removeEventListener('keyup', onNavUp);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVis);
      unbind();
      window.removeEventListener('resize', resize);
      ov.removeEventListener('pointerdown', onDown);
      ov.removeEventListener('pointermove', onMove);
      ov.removeEventListener('pointerleave', onLeave);
      ov.removeEventListener('pointerup', onUp);
      ov.removeEventListener('dblclick', onDbl);
      ov.removeEventListener('wheel', onWheel);
      ov.removeEventListener('contextmenu', onCtx);
      scene.dispose();
      try {
        scene.renderer.dispose();
      } catch {
        // 渲染器还没初始化完成时卸载
      }
    };
  }, [preference]);

  return (
    <div className="game-view">
      <canvas key={preference} ref={glRef} className="layer" />
      <canvas ref={uiRef} className="layer overlay" onDragOver={e=>{if(e.dataTransfer.types.includes('application/x-xj-craft'))e.preventDefault();}}
        onDrop={e=>{
          const raw=e.dataTransfer.getData('application/x-xj-craft');
          if(!raw||world.dockedStationId!=null)return;
          e.preventDefault();
          try{
            const {typeKey,quantity}=JSON.parse(raw);
            if(typeof typeKey==='string'&&Number.isSafeInteger(quantity)&&quantity>0)void act.req(MsgType.CraftOrder,{kind:'launch',typeKey,quantity});
          }catch{}
        }}/>
    </div>
  );
}
