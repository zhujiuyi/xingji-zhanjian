import { useEffect, useRef } from 'react';
import { add, scale, sub, type Vec3 } from '@xj/shared/math/vec3';
import { renderPos } from '../../net/prediction';
import { useUi } from '../../state/store';
import { world } from '../../state/world';
import { getWaypointQueue } from '../../command/waypoints';

const SIZE = 196;
const RANGE_M = 120_000;

/** 世界坐标相对中心的水平投影 → 小地图像素坐标 */
export function worldToMinimap(pos: Vec3, center: Vec3, size = SIZE, rangeM = RANGE_M): { x: number; y: number } {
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
export function minimapToOffset(px: number, py: number, size = SIZE, rangeM = RANGE_M): Vec3 {
  const half = size / 2;
  const scaleM = rangeM / (half - 10);
  return { x: (px - half) * scaleM, y: 0, z: (py - half) * scaleM };
}

/**
 * 指挥视角右下角战术雷达小地图（M9b-2）：
 * 展示 120 km 战区内的友军、敌军、选中中队、航路点与镜头焦点，点击即可瞬移指挥视角。
 */
export function TacticalMinimap({ onPanTo }: { onPanTo?: (offset: Vec3) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tick = useUi((s) => s.tick);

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

    // 雷达同心距离圈（40 / 80 / 120 km）与十字轴
    ctx.strokeStyle = 'rgba(79, 209, 255, 0.16)';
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

    // 画选中中队的路径点虚线
    ctx.save();
    ctx.strokeStyle = 'rgba(79, 209, 255, 0.72)';
    ctx.setLineDash([3, 3]);
    for (const sq of ui.squadrons) {
      if (!selSet.has(sq.id)) continue;
      const ships = sq.shipIds.map((id) => world.entities.get(id)).filter((e): e is NonNullable<typeof e> => !!e);
      if (!ships.length) continue;
      let avg: Vec3 = { x: 0, y: 0, z: 0 };
      for (const s of ships) avg = add(avg, renderPos(s.pred));
      avg = scale(avg, 1 / ships.length);
      const q = getWaypointQueue(sq.id);
      const pts: Vec3[] = q.length ? [avg, ...q] : sq.order.kind === 'moveTo' ? [avg, sq.order.pos] : [];
      if (pts.length > 1) {
        ctx.beginPath();
        pts.forEach((pt, i) => {
          const p = worldToMinimap(pt, center);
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
      const p = worldToMinimap(pos, center);
      const hostile = ent.snap.standing === 'hostile';
      const own = ent.snap.standing === 'self' || ent.snap.standing === 'own';
      ctx.fillStyle = hostile ? '#ff4d5a' : own ? '#2ee59d' : '#70b8ff';
      ctx.fillRect(p.x - 1.5, p.y - 1.5, 3, 3);
    }

    // 标出选中中队外圈
    for (const sq of ui.squadrons) {
      if (!selSet.has(sq.id)) continue;
      const ships = sq.shipIds.map((id) => world.entities.get(id)).filter((e): e is NonNullable<typeof e> => !!e);
      if (!ships.length) continue;
      let avg: Vec3 = { x: 0, y: 0, z: 0 };
      for (const s of ships) avg = add(avg, renderPos(s.pred));
      avg = scale(avg, 1 / ships.length);
      const p = worldToMinimap(avg, center);
      ctx.strokeStyle = '#4fd1ff';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 6, 0, Math.PI * 2);
      ctx.stroke();
    }

    // 中心标记（指挥锚点/座舰）
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(half, half, 2.5, 0, Math.PI * 2);
    ctx.fill();
  }, [tick]);

  const handleClick = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!onPanTo) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const off = minimapToOffset(e.clientX - rect.left, e.clientY - rect.top);
    const center = world.commandCenter();
    onPanTo(center ? sub(add(center, off), center) : off);
  };

  return (
    <div className="tactical-minimap" title="点击小地图快速平移指挥视角（范围 120 km）">
      <div className="tactical-minimap-head">
        <span>战术雷达</span>
        <span className="mono">120 km</span>
      </div>
      <canvas ref={canvasRef} width={SIZE} height={SIZE} onPointerDown={handleClick} />
    </div>
  );
}
