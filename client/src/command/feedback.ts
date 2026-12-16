import { create } from 'zustand';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { Vec3 } from '@xj/shared/math/vec3';
import type { SpaceScene } from '../scene/spaceScene';

const pack = loadConfigPack();

export type CommandPingKind = 'move' | 'attack' | 'follow' | 'hold';

interface CommandPing {
  kind: CommandPingKind;
  pos: Vec3;
  label?: string;
  at: number;
  durationMs: number;
}

const pings: CommandPing[] = [];

/** 在指挥视角落点触发一个扩散指令波纹，给玩家即时的 RTS 下令视觉反馈。 */
export function pushCommandPing(kind: CommandPingKind, pos: Vec3, label?: string): void {
  pings.push({ kind, pos: { x: pos.x, y: pos.y, z: pos.z }, label, at: performance.now(), durationMs: 750 });
  if (pings.length > 24) pings.shift();
}

const PING_COLOR: Record<CommandPingKind, string> = {
  move: '#4fd1ff',
  attack: '#ff4d5a',
  follow: '#5aa9ff',
  hold: '#f5a524',
};

/** 在 2D 叠加层绘制所有活跃的 RTS 指令落点波纹。 */
export function drawCommandPings(ctx: CanvasRenderingContext2D, scene: SpaceScene, w: number, h: number): void {
  if (!pings.length) return;
  const now = performance.now();
  const pt = { x: 0, y: 0, depth: 0 };
  let write = 0;
  ctx.save();
  for (let i = 0; i < pings.length; i++) {
    const p = pings[i];
    const age = now - p.at;
    if (age >= p.durationMs) continue;
    pings[write++] = p;
    if (!scene.projectInto(p.pos, w, h, pt)) continue;
    const t = age / p.durationMs;
    const alpha = Math.max(0, 1 - t);
    const color = PING_COLOR[p.kind];
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.globalAlpha = alpha * 0.92;
    ctx.lineWidth = p.kind === 'attack' ? 2.2 : 1.8;

    if (p.kind === 'attack') {
      // 攻击：收缩十字准星 + 外环脉冲
      const r = 26 - t * 14;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, Math.max(6, r), 0, Math.PI * 2);
      ctx.stroke();
      const arm = Math.max(8, r + 6);
      ctx.beginPath();
      ctx.moveTo(pt.x - arm, pt.y);
      ctx.lineTo(pt.x - arm + 6, pt.y);
      ctx.moveTo(pt.x + arm - 6, pt.y);
      ctx.lineTo(pt.x + arm, pt.y);
      ctx.moveTo(pt.x, pt.y - arm);
      ctx.lineTo(pt.x, pt.y - arm + 6);
      ctx.moveTo(pt.x, pt.y + arm - 6);
      ctx.lineTo(pt.x, pt.y + arm);
      ctx.stroke();
    } else {
      // 移动 / 跟随 / 坚守：双环向外扩散
      const r1 = 6 + t * 28;
      const r2 = 3 + t * 16;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, r1, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = alpha * 0.55;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, r2, 0, Math.PI * 2);
      ctx.stroke();
    }
    if (p.label) {
      ctx.globalAlpha = alpha;
      ctx.font = '600 11px "Noto Sans SC", "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(p.label, pt.x, pt.y - 16 - t * 10);
      ctx.textAlign = 'left';
    }
  }
  pings.length = write;
  ctx.restore();
}

/** 指挥视角下的鼠标左键点选模式（方便不习惯右键的玩家点按钮后再左键点目标）。 */
export type TacticalCmdMode = 'attack' | 'move' | null;

export const useCmdMode = create<{
  mode: TacticalCmdMode;
  setMode: (mode: TacticalCmdMode) => void;
}>((set) => ({
  mode: null,
  setMode: (mode) => set({ mode }),
}));

export interface SquadRoleMeta {
  glyph: string;
  label: string;
  tier: 'light' | 'medium' | 'heavy';
  color: string;
}

/** 按舰型返回直观的战术职能图标、中文简称与分级（轻型/中型/主力），用于 3D 标志、中队卡片与募兵筛选。 */
export function squadRoleMeta(shipType: string): SquadRoleMeta {
  const hull = pack.ships[shipType];
  const cls = hull?.class ?? '';
  const roles = hull?.roles ?? [];
  if (roles.includes('logistics') || shipType.includes('logi') || shipType.includes('repair')) {
    return { glyph: '✚', label: '后勤', tier: 'medium', color: '#4ee6a8' };
  }
  if (roles.includes('ewar') || roles.includes('recon') || shipType.includes('ewar')) {
    return { glyph: '◎', label: '电战', tier: 'light', color: '#c48bff' };
  }
  if (cls === 'battleship' || cls === 'dreadnought' || cls === 'carrier' || cls === 'titan' || cls === 'battlecruiser') {
    return { glyph: '★', label: cls === 'battlecruiser' ? '战巡' : cls === 'battleship' ? '战列' : '旗舰', tier: 'heavy', color: '#ffb84d' };
  }
  if (cls === 'cruiser' || cls === 'destroyer') {
    return { glyph: '◆', label: cls === 'cruiser' ? '巡洋' : '驱逐', tier: 'medium', color: '#63c5ff' };
  }
  if (cls === 'industrial' || cls === 'mining') {
    return { glyph: '⛏', label: '工业', tier: 'light', color: '#b5c2d1' };
  }
  return { glyph: '▲', label: '护卫', tier: 'light', color: '#78e0b8' };
}
