import { useEffect, useRef, useState } from 'react';
import { add, scale, type Vec3 } from '@xj/shared/math/vec3';
import { renderPos } from '../../net/prediction';
import { useUi } from '../../state/store';
import { world } from '../../state/world';
import { getWaypointQueue } from '../../command/waypoints';
import { view } from '../../scene/GameView';

const SIZE = 204;
const DEFAULT_RANGE_M = 120_000;
const RANGES = [60_000, 120_000, 250_000] as const;

/** 世界坐标相对中心的水平投影 → 小地图像素坐标 */
export function worldToMinimap(pos: Vec3, center: Vec3, size = SIZE, rangeM = DEFAULT_RANGE_M): { x: number; y: number } {
  const half = size / 2;
  const dx = pos.x - center.x;
  const dz = pos.z - center.z;
  const scalePx = (half - 10) / rangeM;
  return {
    x: Math.max(4, Math.min(size - 4, half + dx * scalePx)),
    y: Math.max(4, Math.min(size - 4, half + dz * scalePx)),
  };
}

/** 小地图点击像素 → 相对指挥中心的水平偏移向量 */
export function minimapToOffset(px: number, py: number, size = SIZE, rangeM = DEFAULT_RANGE_M): Vec3 {
  const half = size / 2;
  const scaleM = rangeM / (half - 10);
  return { x: (px - half) * scaleM, y: 0, z: (py - half) * scaleM };
}

/**
 * 指挥视角右下角交互式战术全息雷达：
 * - 支持 60 / 120 / 250 km 三档量程切换；
 * - 左键点击/拖拽：瞬间平移指挥镜头；
 * - 右键点击：直接向落点下达行军或自动集火指令（支持 Shift 追加航点）。
 */
export function TacticalMinimap({
  onPanTo,
  onOrderTo,
}: {
  onPanTo?: (offset: Vec3) => void;
  onOrderTo?: (worldPos: Vec3, appendQueue: boolean) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragging = useRef(false);
  const tick = useUi((s) => s.tick);
  const [rangeM, setRangeM] = useState<number>(DEFAULT_RANGE_M);

  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (cv.width !== SIZE * dpr || cv.height !== SIZE * dpr) {
      cv.width = SIZE * dpr;
      cv.height = SIZE * dpr;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, SIZE, SIZE);

    const center = world.commandCenter() ?? { x: 0, y: 0, z: 0 };
    const ui = useUi.getState();
    const selSet = new Set(ui.cmdSelection);
    const half = SIZE / 2;

    // 雷达同心距离圈与十字轴
    ctx.strokeStyle = 'rgba(79, 209, 255, 0.14)';
    ctx.lineWidth = 1;
    for (const frac of [0.33, 0.66, 1]) {
      ctx.beginPath();
      ctx.arc(half, half, (half - 10) * frac, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(half, 6);
    ctx.lineTo(half, SIZE - 6);
    ctx.moveTo(6, half);
    ctx.lineTo(SIZE - 6, half);
    ctx.stroke();

    // 画选中中队的攻击/移动路线
    ctx.save();
    for (const sq of ui.squadrons) {
      if (!selSet.has(sq.id)) continue;
      const ships = sq.shipIds.map((id) => world.entities.get(id)).filter((e): e is NonNullable<typeof e> => !!e);
      if (!ships.length) continue;
      let avg: Vec3 = { x: 0, y: 0, z: 0 };
      for (const s of ships) avg = add(avg, renderPos(s.pred));
      avg = scale(avg, 1 / ships.length);
      const q = getWaypointQueue(sq.id);
      let pts: Vec3[] = [];
      let color = 'rgba(79, 209, 255, 0.78)';
      if (q.length) pts = [avg, ...q];
      else if (sq.order.kind === 'moveTo') pts = [avg, sq.order.pos];
      else if (sq.order.kind === 'attack') {
        const t = world.entities.get(sq.order.targetId);
        if (t) { pts = [avg, renderPos(t.pred)]; color = 'rgba(255, 77, 90, 0.85)'; }
      }
      if (pts.length > 1) {
        ctx.strokeStyle = color;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        pts.forEach((pt, i) => {
          const p = worldToMinimap(pt, center, SIZE, rangeM);
          if (i === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        });
        ctx.stroke();
      }
    }
    ctx.restore();

    // 绘制所有舰船与建筑点位
    for (const ent of world.entities.values()) {
      if (ent.snap.kind !== 'ship' && ent.snap.kind !== 'structure') continue;
      const pos = ent.snap.kind === 'ship' ? renderPos(ent.pred) : ent.snap.motion.pos;
      const p = worldToMinimap(pos, center, SIZE, rangeM);
      const hostile = ent.snap.standing === 'hostile';
      const own = ent.snap.standing === 'self' || ent.snap.standing === 'own';
      ctx.fillStyle = hostile ? '#ff4d5a' : own ? '#2ee59d' : '#70b8ff';
      const sz = ent.snap.kind === 'structure' ? 4 : 3;
      ctx.fillRect(p.x - sz / 2, p.y - sz / 2, sz, sz);
    }

    // 标出选中中队外圈
    for (const sq of ui.squadrons) {
      if (!selSet.has(sq.id)) continue;
      const ships = sq.shipIds.map((id) => world.entities.get(id)).filter((e): e is NonNullable<typeof e> => !!e);
      if (!ships.length) continue;
      let avg: Vec3 = { x: 0, y: 0, z: 0 };
      for (const s of ships) avg = add(avg, renderPos(s.pred));
      avg = scale(avg, 1 / ships.length);
      const p = worldToMinimap(avg, center, SIZE, rangeM);
      ctx.strokeStyle = '#4fd1ff';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 6, 0, Math.PI * 2);
      ctx.stroke();
    }

    // 当前战术镜头焦点视野框
    const camTarget = add(center, view.camera.cmdPan);
    const cp = worldToMinimap(camTarget, center, SIZE, rangeM);
    const boxHalf = Math.max(8, Math.min(48, (view.camera.cmdHeight * 0.42 * (half - 10)) / rangeM));
    ctx.strokeStyle = 'rgba(232, 244, 255, 0.72)';
    ctx.lineWidth = 1.1;
    ctx.strokeRect(cp.x - boxHalf, cp.y - boxHalf * 0.7, boxHalf * 2, boxHalf * 1.4);

    // 中心标记（指挥锚点/座舰）
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(half, half, 2.5, 0, Math.PI * 2);
    ctx.fill();
  }, [tick, rangeM]);

  const offsetFromEvent = (e: React.PointerEvent<HTMLCanvasElement> | React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return minimapToOffset(e.clientX - rect.left, e.clientY - rect.top, SIZE, rangeM);
  };

  const handleDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button === 2) {
      e.preventDefault();
      e.stopPropagation();
      const center = world.commandCenter();
      if (!center || !onOrderTo) return;
      onOrderTo(add(center, offsetFromEvent(e)), e.shiftKey);
      return;
    }
    if (e.button === 0 && onPanTo) {
      dragging.current = true;
      e.currentTarget.setPointerCapture(e.pointerId);
      onPanTo(offsetFromEvent(e));
    }
  };
  const handleMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!dragging.current || !onPanTo) return;
    onPanTo(offsetFromEvent(e));
  };
  const handleUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (dragging.current) {
      dragging.current = false;
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  return (
    <div className="tactical-minimap" title="左键拖动平移视角 · 右键直接向落点行军/集火（Shift 追加航点）">
      <div className="tactical-minimap-head">
        <span>战术雷达</span>
        <div className="tactical-minimap-ranges">
          {RANGES.map((r) => (
            <button key={r} type="button" className={rangeM === r ? 'active' : ''} onClick={() => setRangeM(r)}>
              {r / 1000}k
            </button>
          ))}
        </div>
      </div>
      <canvas
        ref={canvasRef}
        width={SIZE}
        height={SIZE}
        onPointerDown={handleDown}
        onPointerMove={handleMove}
        onPointerUp={handleUp}
        onContextMenu={(e) => e.preventDefault()}
      />
      <div className="tactical-minimap-foot">左键移镜 · 右键调兵</div>
    </div>
  );
}
