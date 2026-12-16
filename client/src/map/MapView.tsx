import { useEffect, useMemo, useRef, useState } from 'react';
import { actionForEvent, bindingLabel } from '../input/bindings';
import { loadStarMap } from '@xj/shared/world/starMap';
import { MsgType } from '@xj/shared/protocol/messages';
import type { AssetLocationSummary } from '@xj/shared/asset/types';
import * as act from '../game/actions';
import { openWindowIntent, useUi, type MapMode } from '../state/store';
import { assetCountsBySystem } from './mapLogic';
import { loadDraft, saveDraft, useMapUi } from './mapState';
import { mapRuntime } from './mapScene';
import { enterRegion, enterSystem, focusCurrent, goUniverse, goUp, openSearchResult } from './mapNav';
import { buildSearchIndex, searchMap, SEARCH_KIND_NAME, type SearchEntry } from './search';
import { addWaypoint, setDestination, toggleAvoid } from './routeActions';
import { SystemInfoPanel } from './SystemInfoPanel';
import { RoutePanel } from './RoutePanel';
import { LayerPanel, MapLegend } from './LayerPanel';
import { SupplyLayer } from './SupplyLayer';
import { handlePendingClick, StrategicCommandBar, StrategicCtxItems, StrategicFleetList, StrategicWarnings } from './StrategicPanel';
import { issueSiege } from './strategicState';
import { useStrategic } from './strategicState';
import { TerritoryPanel } from './TerritoryPanel';
import { ensurePlanetInfos, refreshTerritoryMap, setTerritoryFocus } from './territoryState';
import { JumpPanel } from './capital/JumpPanel';
import { ProbePlacementView } from './ProbePlacementView';
import { exploredProgress, useExplorationFog } from './explorationFog';
import { loadValueLayer } from './dataLayersLoad';
import { isValueLayer } from './dataLayers';
import { refreshStrategic } from './strategicState';
import type { DataLayer } from './mapLogic';
import './map.css';

const map = loadStarMap();

const setMode = (m: MapMode | null) => {
  const ui = useUi.getState();
  ui.set({ windows: { ...ui.windows, map: m } });
};

/**
 * 星图与战略地图（《操作与界面设计》第 6 章；M1 计划任务 15）。
 * 一个地图场景两种模式；3D 画面由 GameView 的渲染循环画（工程决定 21），这里是文字叠加层和界面。
 */
export function MapView() {
  const mode = useUi((s) => s.windows.map);
  if (!mode) return null;
  if (mode === 'probes') return <ProbePlacementView close={() => setMode(null)} />;
  return <MapShell mode={mode} />;
}

function MapShell({ mode }: { mode: MapMode }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const fullscreen = useMapUi((s) => s.fullscreen);
  const ctx = useMapUi((s) => s.ctx);
  const charId = useUi((s) => s.characterId);
  const inv = useUi((s) => s.dataVersion.inventory);
  const ships = useUi((s) => s.dataVersion.ships);

  // 挂上叠加层；每次打开都从宇宙层开始（6.2）
  useEffect(() => {
    mapRuntime.attach(canvasRef.current!, rootRef.current!);
    goUniverse(true);
    const st = useMapUi.getState();
    const here = useUi.getState().location?.systemId ?? null;
    if (st.selected == null && here != null) st.set({ selected: here });
    return () => {
      mapRuntime.detach();
      mapRuntime.labels.hover = null;
      useMapUi.getState().set({ ctx: null });
    };
  }, []);

  // 领土数据（M5 任务 18）：每次打开地图拉一次；推送刷新时关注正在看内部的星系和选中的星系
  const interiorId = useMapUi((s) => s.interiorId);
  const selectedSys = useMapUi((s) => s.selected);
  const corpVer = useUi((s) => s.dataVersion.corp);
  useEffect(() => {
    void refreshTerritoryMap();
    setTerritoryFocus(() => [useMapUi.getState().interiorId, useMapUi.getState().selected]);
  }, [corpVer]);
  useEffect(() => {
    void ensurePlanetInfos(interiorId);
  }, [interiorId]);
  useEffect(() => {
    if (selectedSys !== interiorId) void ensurePlanetInfos(selectedSys);
  }, [selectedSys, interiorId]);

  // 路线草稿与探索迷雾记录按角色读回
  useEffect(() => {
    if (charId != null && useMapUi.getState().draftOwner !== charId) loadDraft(charId);
    if (charId != null && useExplorationFog.getState().charId !== charId) useExplorationFog.getState().load(charId);
  }, [charId]);

  // 以服务器回传的路线为准（航点、避开列表、偏好；服务器到达航点后会删掉它）
  const serverRoute = useUi((s) => s.route);
  useEffect(() => {
    if (!serverRoute.waypoints || !serverRoute.avoid || !serverRoute.preference) return;
    saveDraft({ waypoints: serverRoute.waypoints, avoid: serverRoute.avoid, preference: serverRoute.preference });
  }, [serverRoute]);

  // 我的资产（数据层和信息面板用）
  useEffect(() => {
    let alive = true;
    void act.req(MsgType.AssetsQuery).then((r) => {
      if (!alive || !r.ok) return;
      const rows = (r.payload as AssetLocationSummary[] | null) ?? [];
      const st = useMapUi.getState();
      st.set({ assets: assetCountsBySystem(map, rows), assetsVersion: st.assetsVersion + 1 });
    });
    return () => {
      alive = false;
    };
  }, [inv, ships]);

  // 键盘（9.4）：关闭 / 取消（Esc）、返回上一层（Backspace）、回当前位置（空格）、搜索（Ctrl+F）；键位按设置 → 键位
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
      const id = actionForEvent(e, ['map']);
      if (id === 'map.search') {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      if (typing || !id) return;
      if (id === 'map.close') {
        if (useMapUi.getState().ctx) useMapUi.getState().set({ ctx: null });
        else if (useStrategic.getState().pending) useStrategic.getState().set({ pending: null, patrol: [] });
        else setMode(null);
      } else if (id === 'map.up') {
        e.preventDefault();
        goUp();
      } else if (id === 'map.focusCurrent') {
        e.preventDefault();
        focusCurrent();
      }
    };
    window.addEventListener('keydown', down);
    return () => window.removeEventListener('keydown', down);
  }, []);

  // 鼠标（6.1）
  useEffect(() => {
    const cv = canvasRef.current!;
    let drag: { button: number; x: number; y: number; moved: boolean } | null = null;
    const local = (e: MouseEvent) => {
      const r = cv.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const pickAt = (x: number, y: number) => {
      const s = mapRuntime.ensure();
      if (useMapUi.getState().level === 'system') {
        const o = s.pickInterior(x, y);
        if (o) return { obj: o, systemId: null as number | null };
      }
      return { obj: null, systemId: s.pickSystem(x, y) };
    };
    const onDown = (e: PointerEvent) => {
      const p = local(e);
      useMapUi.getState().set({ ctx: null });
      drag = { button: e.button, x: p.x, y: p.y, moved: false };
      cv.setPointerCapture(e.pointerId);
      if (e.button === 1) e.preventDefault();
    };
    const onMove = (e: PointerEvent) => {
      const p = local(e);
      mapRuntime.labels.mouse = p;
      if (!drag) {
        const hit = pickAt(p.x, p.y);
        mapRuntime.labels.hover = hit.obj ? { kind: 'interior', obj: hit.obj } : hit.systemId != null ? { kind: 'system', id: hit.systemId } : null;
        cv.style.cursor = mapRuntime.labels.hover ? 'pointer' : 'default';
        return;
      }
      if (!drag.moved && Math.hypot(p.x - drag.x, p.y - drag.y) < 4) return;
      drag.moved = true;
      mapRuntime.labels.hover = null;
      const s = mapRuntime.ensure();
      const flat = useMapUi.getState().flat;
      if ((drag.button === 0 && flat) || drag.button === 1) s.cam.pan(e.movementX, e.movementY, cv.clientHeight);
      else if (drag.button === 0) s.cam.rotate(e.movementX, e.movementY);
    };
    const onUp = (e: PointerEvent) => {
      const d = drag;
      drag = null;
      if (cv.hasPointerCapture(e.pointerId)) cv.releasePointerCapture(e.pointerId);
      if (!d || d.moved) return;
      const p = local(e);
      const hit = pickAt(p.x, p.y);
      const st = useMapUi.getState();
      const strategic = useUi.getState().windows.map === 'strategic';
      // 战略模式有待定指令：点星系就是选目标
      const targetSys = hit.obj ? st.interiorId : hit.systemId;
      if (strategic && targetSys != null && (d.button === 0 || d.button === 2) && handlePendingClick(targetSys, e.shiftKey)) return;
      // M6 任务 14：战略模式 Alt + 右键星球 = 围攻
      if (strategic && d.button === 2 && e.altKey && hit.obj?.kind === 'planet') {
        void issueSiege(hit.obj.id, e.shiftKey);
        return;
      }
      if (d.button === 0) {
        if (hit.obj) st.set({ selected: st.interiorId ?? st.selected });
        else if (hit.systemId != null) st.set({ selected: hit.systemId });
      } else if (d.button === 2) {
        // 右键：星系或空间站的路线菜单（6.4）
        if (hit.obj) {
          const sysId = st.interiorId!;
          if (hit.obj.kind === 'station') st.set({ ctx: { x: e.clientX, y: e.clientY, systemId: sysId, stationId: hit.obj.id } });
          else if(hit.obj.kind==='structure')openWindowIntent('structure',{structureId:hit.obj.id});
          else if (hit.obj.kind === 'planet') st.set({ ctx: { x: e.clientX, y: e.clientY, systemId: sysId, stationId: null, planetId: hit.obj.id } });
          else if (hit.obj.kind === 'gate' && hit.obj.destSystemId != null)
            st.set({ ctx: { x: e.clientX, y: e.clientY, systemId: hit.obj.destSystemId, stationId: null } });
          else st.set({ ctx: { x: e.clientX, y: e.clientY, systemId: sysId, stationId: null } });
        } else if (hit.systemId != null) st.set({ ctx: { x: e.clientX, y: e.clientY, systemId: hit.systemId, stationId: null } });
      }
    };
    const onDbl = (e: MouseEvent) => {
      const p = local(e);
      const s = mapRuntime.ensure();
      const st = useMapUi.getState();
      const hit = pickAt(p.x, p.y);
      if (st.level === 'universe') {
        const sys = hit.systemId != null ? map.systems[hit.systemId] : null;
        const region = sys ? s.regionById.get(sys.regionId) : s.pickRegion(p.x, p.y);
        if (region) enterRegion(region.id);
      } else if (st.level === 'region') {
        if (hit.systemId != null) enterSystem(hit.systemId);
        else {
          const region = s.pickRegion(p.x, p.y);
          if (region) enterRegion(region.id);
        }
      } else {
        // 星系内部：双击星门进入目标星系；双击周围星系进入它
        if (hit.obj?.kind === 'gate' && hit.obj.destSystemId != null) enterSystem(hit.obj.destSystemId);
        else if (!hit.obj && hit.systemId != null) enterSystem(hit.systemId);
      }
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const s = mapRuntime.ensure();
      const cam = s.cam;
      const before = cam.goalDistance;
      cam.zoom(e.deltaY);
      // 朝鼠标所指的位置缩放
      const p = local(e);
      const g = s.groundPoint(p.x, p.y);
      if (g && useMapUi.getState().level !== 'system') {
        const k = 1 - cam.goalDistance / before;
        cam.goalTarget = {
          x: cam.goalTarget.x + (g.x - cam.goalTarget.x) * k,
          y: cam.goalTarget.y,
          z: cam.goalTarget.z + (-g.y - cam.goalTarget.z) * k,
        };
      }
    };
    const onCtx = (e: MouseEvent) => e.preventDefault();
    // 中键按下时不让浏览器进入自动滚动
    const onMouseDown = (e: MouseEvent) => {
      if (e.button === 1) e.preventDefault();
    };
    const onLeave = () => {
      if (!drag) mapRuntime.labels.hover = null;
    };
    cv.addEventListener('pointerdown', onDown);
    cv.addEventListener('pointermove', onMove);
    cv.addEventListener('pointerup', onUp);
    cv.addEventListener('pointerleave', onLeave);
    cv.addEventListener('dblclick', onDbl);
    cv.addEventListener('wheel', onWheel, { passive: false });
    cv.addEventListener('contextmenu', onCtx);
    cv.addEventListener('mousedown', onMouseDown);
    return () => {
      cv.removeEventListener('pointerdown', onDown);
      cv.removeEventListener('pointermove', onMove);
      cv.removeEventListener('pointerup', onUp);
      cv.removeEventListener('pointerleave', onLeave);
      cv.removeEventListener('dblclick', onDbl);
      cv.removeEventListener('wheel', onWheel);
      cv.removeEventListener('contextmenu', onCtx);
      cv.removeEventListener('mousedown', onMouseDown);
    };
  }, []);

  return (
    <div ref={rootRef} className={`map-root ${fullscreen ? 'full' : 'windowed'}`} onContextMenu={(e) => e.preventDefault()}>
      <canvas ref={canvasRef} className="map-labels" />
      <div className="map-topleft">
        <Breadcrumb />
        <SearchBox inputRef={searchRef} />
      </div>
      <QuickTacticalBar mode={mode} />
      <TopRight mode={mode} />
      <div className="map-panel">
        {mode === 'nav' ? (
          <>
            <SystemInfoPanel />
            <TerritoryPanel />
            <RoutePanel />
            <LayerPanel />
          </>
        ) : (
          <>
            <StrategicWarnings />
            <SupplyLayer />
              <StrategicFleetList />
            <SystemInfoPanel />
            <TerritoryPanel />
            <RoutePanel />
          </>
        )}
        <JumpPanel />
      </div>
      <MapLegend />
      {mode === 'strategic' && <StrategicCommandBar />}
      {ctx && <MapContextMenu />}
    </div>
  );
}

const QUICK_LAYERS: { key: DataLayer; label: string }[] = [
  { key: 'security', label: '安全区' },
  { key: 'sovereignty', label: '势力疆域' },
  { key: 'war', label: '战火前线' },
  { key: 'territory', label: '封地领主' },
  { key: 'price', label: '物价热力' },
  { key: 'resources', label: '资源分布' },
];

/** M9b-1 顶部星图战略沙盘快捷切换条（一键切图层 / 舰队 / 探索迷雾） */
function QuickTacticalBar({ mode }: { mode: MapMode }) {
  const layer = useMapUi((s) => s.layer);
  const showOwnFleets = useMapUi((s) => s.showOwnFleets);
  const showFog = useMapUi((s) => s.showFog);
  const assets = useMapUi((s) => s.assets);
  const set = useMapUi((s) => s.set);
  const here = useUi((s) => s.location?.systemId);
  const visited = useExplorationFog((s) => s.visited);
  const prog = useMemo(() => exploredProgress(map, visited, assets, here), [visited, assets, here]);

  const pick = (k: DataLayer) => {
    set({ layer: k });
    if (isValueLayer(k)) void loadValueLayer(k);
  };

  return (
    <div className="map-quickbar" role="toolbar" aria-label="战略沙盘图层快捷切换">
      {mode === 'nav' &&
        QUICK_LAYERS.map((it) => (
          <button key={it.key} type="button" className={layer === it.key ? 'active' : ''} onClick={() => pick(it.key)}>
            {it.label}
          </button>
        ))}
      <button
        type="button"
        className={showOwnFleets ? 'active' : ''}
        title="在星图叠加显示我方 NPC 舰队与行军动向"
        onClick={() => {
          const next = !showOwnFleets;
          set({ showOwnFleets: next });
          if (next) void refreshStrategic();
        }}
      >
        我方舰队
      </button>
      <button
        type="button"
        className={showFog ? 'active' : ''}
        title={`外圈未开拓区探索迷雾（已开拓 ${prog.explored}/${prog.total} 星系，其中低安/无主外圈 ${prog.wildExplored}/${prog.wildTotal}）`}
        onClick={() => set({ showFog: !showFog })}
      >
        探索迷雾 {prog.explored}/{prog.total}
      </button>
    </div>
  );
}

function Breadcrumb() {
  const level = useMapUi((s) => s.level);
  const regionId = useMapUi((s) => s.regionId);
  const interiorId = useMapUi((s) => s.interiorId);
  return (
    <div className="map-crumbs">
      <span className={`map-link${level === 'universe' ? ' cur' : ''}`} onClick={() => goUniverse()}>
        宇宙
      </span>
      {level !== 'universe' && regionId != null && (
        <>
          <span className="map-sep">›</span>
          <span className={`map-link${level === 'region' ? ' cur' : ''}`} onClick={() => enterRegion(regionId)}>
            {map.regions[regionId]?.name}
          </span>
        </>
      )}
      {level === 'system' && interiorId != null && (
        <>
          <span className="map-sep">›</span>
          <span className="map-link cur">{map.systems[interiorId]?.name}</span>
        </>
      )}
    </div>
  );
}

function SearchBox({ inputRef }: { inputRef: React.RefObject<HTMLInputElement> }) {
  const index = useMemo(() => buildSearchIndex(map), []);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [cur, setCur] = useState(0);
  const results = useMemo(() => searchMap(index, q, 10), [index, q]);
  const choose = (e: SearchEntry | undefined) => {
    if (!e) return;
    openSearchResult(e);
    setOpen(false);
    inputRef.current?.blur();
  };
  return (
    <div className="map-search">
      <input
        ref={inputRef}
        value={q}
        placeholder="搜索星系、星域、空间站（Ctrl+F，支持拼音首字母）"
        onChange={(e) => {
          setQ(e.target.value);
          setCur(0);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            setQ('');
            setOpen(false);
            inputRef.current?.blur();
          } else if (e.key === 'Enter') choose(results[cur] ?? results[0]);
          else if (e.key === 'ArrowDown') {
            e.preventDefault();
            setCur((c) => Math.min(results.length - 1, c + 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setCur((c) => Math.max(0, c - 1));
          }
        }}
      />
      {open && q.trim() && (
        <div className="map-results">
          {results.length === 0 && <div className="map-dim map-res">没有找到</div>}
          {results.map((r, i) => (
            <div key={`${r.kind}-${r.id}`} className={`map-res${i === cur ? ' cur' : ''}`} onMouseDown={() => choose(r)} onMouseEnter={() => setCur(i)}>
              <span className="map-grow">{r.name}</span>
              <span className="map-dim">
                {SEARCH_KIND_NAME[r.kind]} · {r.hint}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function TopRight({ mode }: { mode: MapMode }) {
  const flat = useMapUi((s) => s.flat);
  const fullscreen = useMapUi((s) => s.fullscreen);
  const set = useMapUi((s) => s.set);
  const fps = useUi((s) => s.fps);
  return (
    <div className="map-topright">
      <span className="map-fps mono" title="地图帧率">
        {fps} FPS
      </span>
      <div className="map-seg">
        <button className={mode === 'nav' ? 'active' : ''} onClick={() => setMode('nav')} title={bindingLabel('window.map')}>
          星图
        </button>
        <button className={mode === 'strategic' ? 'active' : ''} onClick={() => setMode('strategic')} title={bindingLabel('window.strategic')}>
          战略地图
        </button>
      </div>
      <div className="map-seg">
        <button className={flat ? 'active' : ''} onClick={() => set({ flat: true })}>
          2D
        </button>
        <button className={!flat ? 'active' : ''} onClick={() => set({ flat: false })}>
          3D
        </button>
      </div>
      <button onClick={() => set({ fullscreen: !fullscreen })} title={fullscreen ? '缩回 1280×800' : '全屏'}>
        {fullscreen ? '缩回' : '全屏'}
      </button>
      <button onClick={() => setMode(null)} title="Esc">
        关闭
      </button>
    </div>
  );
}

function MapContextMenu() {
  const ctx = useMapUi((s) => s.ctx)!;
  const avoid = useMapUi((s) => s.draft.avoid);
  const close = () => useMapUi.getState().set({ ctx: null });
  const sys = map.systems[ctx.systemId];
  const station = ctx.stationId != null ? map.stations[ctx.stationId] : null;
  const planet = ctx.planetId != null ? map.planets[ctx.planetId] : null;
  if (!sys) return null;
  const avoided = avoid.includes(sys.id);
  const run = (f: () => unknown) => () => {
    close();
    f();
  };
  const x = Math.min(ctx.x, window.innerWidth - 200);
  const y = Math.min(ctx.y, window.innerHeight - 200);
  return (
    <div className="ctxmenu map-ctx" style={{ left: x, top: y }} onPointerDown={(e) => e.stopPropagation()}>
      <div className="title">{station ? station.name : planet ? planet.name : sys.name}</div>
      {planet && (
        <div className="item" onClick={run(() => openWindowIntent('territory', { tab: 'planetDev', planetId: planet.id }))}>
          查看领地
        </div>
      )}
      {station && (
        <div className="item" onClick={run(() => setDestination(station.id))}>
          设为目的地（空间站）
        </div>
      )}
      <div className="item" onClick={run(() => setDestination(sys.id))}>
        {station ? `设为目的地（${sys.name}）` : '设为目的地'}
      </div>
      <div className="item" onClick={run(() => addWaypoint(sys.id))}>
        添加航点
      </div>
      <div className="item" onClick={run(() => toggleAvoid(sys.id))}>
        {avoided ? '取消避开' : '避开此星系'}
      </div>
      <div className="item" onClick={run(() => useMapUi.getState().set({ selected: sys.id }))}>
        查看信息
      </div>
      {useUi.getState().windows.map === 'strategic' && <StrategicCtxItems systemId={sys.id} planetId={ctx.planetId ?? null} close={close} />}
    </div>
  );
}
