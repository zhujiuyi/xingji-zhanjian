import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { ProbeMovePayload, ProbeView } from '@xj/shared/exploration/types';
import { actionForEvent } from '../input/bindings';
import { useUi } from '../state/store';
import { moveProbes, scaleProbesTo, useExploration } from '../ui/exploration/explorationState';
import { mapRuntime } from './mapScene';
import { ProbePlacementScene, type ProbeDrag } from './probePlacementScene';

const radii = loadConfigPack().signals.scan.radiiAu;
const EMPTY_PROBES: readonly ProbeView[] = [];

interface Gesture {
  pointerId: number;
  button: number;
  x: number;
  y: number;
  moved: boolean;
  probe: ProbeDrag | null;
}

export function ProbePlacementView({ close }: { close: () => void }) {
  const systemId = useUi((s) => s.location?.systemId);
  const docked = useUi((s) => s.location?.stationId != null);
  const initialSystem = useRef(systemId);
  const view = useExploration((s) => s.view?.systemId === systemId ? s.view : null);
  const targetId = useExploration((s) => s.probeTargetId);
  const probes = view?.probes ?? EMPTY_PROBES;
  const targets = (view?.signals ?? []).filter((signal) => signal.estimate || (signal.resolved && signal.pos));
  const target = targets.find((signal) => signal.id === targetId);
  const surface = useRef<HTMLDivElement>(null);
  const scene = useRef<ProbePlacementScene | null>(null);
  const markers = useRef(new Map<number, HTMLButtonElement>());
  const gesture = useRef<Gesture | null>(null);
  const sending = useRef(false);
  const [selected, setSelected] = useState<number | null>(null);

  useEffect(() => {
    const el = surface.current!;
    const view = useExploration.getState().view;
    const targetId = useExploration.getState().probeTargetId;
    const instance = new ProbePlacementScene(view?.probes ?? [], view?.signals.find((signal) => signal.id === targetId));
    scene.current = instance;
    for (const [id, marker] of markers.current) instance.bindMarker(id, marker);
    mapRuntime.attachProbeView(instance, el);
    return () => {
      mapRuntime.detach();
      scene.current = null;
      instance.dispose();
    };
  }, []);

  useEffect(() => {
    scene.current?.setProbes(probes);
    scene.current?.setSignal(target);
  }, [probes, target]);

  useEffect(() => {
    if (systemId !== initialSystem.current || docked) close();
    const key = (e: KeyboardEvent) => {
      const action = actionForEvent(e, ['map']);
      if (action === 'map.close' || action === 'map.up') {
        e.preventDefault();
        close();
      } else if (action === 'map.focusCurrent' && !(e.target instanceof HTMLButtonElement || e.target instanceof HTMLSelectElement)) {
        e.preventDefault();
        scene.current?.center();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [close, docked, systemId]);

  const apply = async (positions: ProbeMovePayload['probes']) => {
    if (systemId == null || sending.current) return;
    sending.current = true;
    try {
      await moveProbes(systemId, positions);
    } finally {
      sending.current = false;
      scene.current?.clearPreview();
    }
  };

  const changeRadius = useRef<(e: WheelEvent) => void>();
  changeRadius.current = (e) => {
    if (gesture.current || sending.current || !e.deltaY) return;
    if (e.ctrlKey) {
      scene.current?.cam.zoom(e.deltaY);
      return;
    }
    const i = radii.indexOf(probes[0]?.radiusAu);
    const radius = radii[i + Math.sign(e.deltaY)];
    if (i >= 0 && radius != null) void apply(scaleProbesTo(probes, radius));
  };
  useEffect(() => {
    const el = surface.current!;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      changeRadius.current?.(e);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, []);

  const local = (e: ReactPointerEvent) => {
    const rect = surface.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top, w: rect.width, h: rect.height };
  };

  const begin = (e: ReactPointerEvent, id?: number) => {
    if (gesture.current || sending.current || (e.button !== 0 && e.button !== 1)) return;
    const point = local(e);
    const probe = id != null && e.button === 0 ? scene.current?.beginDrag(id, point.x, point.y, e.shiftKey) ?? null : null;
    if (id != null && e.button === 0 && !probe) return;
    e.preventDefault();
    surface.current!.setPointerCapture(e.pointerId);
    gesture.current = { pointerId: e.pointerId, button: e.button, x: point.x, y: point.y, moved: false, probe };
  };

  const move = (e: ReactPointerEvent) => {
    const drag = gesture.current;
    const instance = scene.current;
    if (!drag || !instance || drag.pointerId !== e.pointerId) return;
    const point = local(e);
    const dx = point.x - drag.x;
    const dy = point.y - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    if (drag.probe) instance.drag(drag.probe, point.x, point.y);
    else if (drag.button === 1) instance.cam.pan(dx, dy, point.h);
    else instance.cam.rotate(dx, dy);
    drag.x = point.x;
    drag.y = point.y;
  };

  const end = (e: ReactPointerEvent, cancelled = false) => {
    const drag = gesture.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    gesture.current = null;
    if (surface.current?.hasPointerCapture(e.pointerId)) surface.current.releasePointerCapture(e.pointerId);
    const point = local(e);
    const placed = drag.probe;
    if (!cancelled && drag.moved && placed && point.x >= 0 && point.y >= 0 && point.x < point.w && point.y < point.h) {
      const probe = probes.find((candidate) => candidate.id === placed.id);
      const pos = scene.current?.drag(placed, point.x, point.y);
      if (probe && pos) {
        void apply([{ id: probe.id, pos, radiusAu: probe.radiusAu }]);
        return;
      }
    }
    scene.current?.clearPreview();
  };

  const select = (id: number) => {
    setSelected(id);
    scene.current?.select(id);
  };

  return (
    <div className="map-root full map-probe-root">
      <div
        ref={surface}
        className="map-probe-surface"
        onPointerDown={begin}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={(e) => end(e, true)}
        onLostPointerCapture={(e) => end(e, true)}
        onContextMenu={(e) => e.preventDefault()}
      >
        {probes.map((probe, index) => (
          <button
            type="button"
            key={probe.id}
            ref={(marker) => {
              if (marker) markers.current.set(probe.id, marker);
              else markers.current.delete(probe.id);
              scene.current?.bindMarker(probe.id, marker);
            }}
            className="map-probe-marker"
            aria-label={`探针 ${index + 1}`}
            aria-pressed={probe.id === selected}
            title={`探针 ${index + 1} · 半径 ${probe.radiusAu} AU`}
            onPointerDown={(e) => { e.stopPropagation(); select(probe.id); begin(e, probe.id); }}
            onClick={() => select(probe.id)}
          >
            {index + 1}
          </button>
        ))}
      </div>
      <div className="map-topleft map-probe-controls">
        <div className="map-crumbs">星图 › 探针布置</div>
        <div className="map-probe-instructions">
          {probes.length ? '拖动探针平移，Shift + 拖动调高度。拖动空白旋转，中键平移。' : '本星系没有已投放的探针。'}
          <div>滚轮调整整组探针半径，Ctrl + 滚轮缩放视图。</div>
          <label>
            信号
            <select value={target?.id ?? ''} onChange={(e) => useExploration.setState({ probeTargetId: Number(e.target.value) || null })}>
              <option value="">不显示</option>
              {targets.map((signal) => <option key={signal.id} value={signal.id}>{signal.code} · {signal.strength.toFixed(1)}%</option>)}
            </select>
          </label>
          <div className="map-btns">
            <button onClick={() => scene.current?.center()} disabled={!probes.length}>探针居中</button>
            <button onClick={close}>返回探索</button>
          </div>
        </div>
      </div>
    </div>
  );
}
