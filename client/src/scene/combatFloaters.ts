import { renderPos } from '../net/prediction';
import type { World } from '../state/world';
import type { SpaceScene } from './spaceScene';

export interface CombatFloater {
  entityId: number;
  text: string;
  color: string;
  bold: boolean;
  /** 创建时间（ms） */
  createdAt: number;
  /** 总显示时长（ms） */
  durationMs: number;
  /** 横向微随机偏移，避免重叠 */
  jitterX: number;
  /** 用于 120ms 内同目标聚合的原始伤害值 */
  rawDmg?: number;
  incoming?: boolean;
}

const MAX_FLOATERS = 64;
const MERGE_WINDOW_MS = 120;

const queue: CombatFloater[] = [];

function trim(): void {
  while (queue.length > MAX_FLOATERS) queue.shift();
}

/** 推入一条战斗伤害/偏斜飘字（120ms 内同目标连续命中自动汇总，防止齐射糊屏）。 */
export function pushDamageFloater(
  entityId: number,
  dmg: number,
  hit: boolean,
  incoming: boolean,
  now = Date.now(),
): void {
  if (!hit || dmg <= 0) {
    // 偏斜提示同样做防刷屏聚合
    const recentMiss = queue.find(
      (f) => f.entityId === entityId && f.text === '偏斜' && now - f.createdAt < 260,
    );
    if (recentMiss) return;
    queue.push({
      entityId,
      text: '偏斜',
      color: '#9db4c9',
      bold: false,
      createdAt: now,
      durationMs: 850,
      jitterX: (Math.random() - 0.5) * 28,
      incoming,
    });
    trim();
    return;
  }

  // 合并短时间内打在同一目标的连续副炮伤害
  for (let i = queue.length - 1; i >= 0; i--) {
    const f = queue[i];
    if (f.entityId === entityId && f.incoming === incoming && f.rawDmg != null && now - f.createdAt <= MERGE_WINDOW_MS) {
      f.rawDmg += dmg;
      f.text = `-${Math.round(f.rawDmg).toLocaleString()}`;
      f.bold = f.rawDmg >= 350;
      f.createdAt = now;
      return;
    }
  }

  const rounded = Math.round(dmg);
  queue.push({
    entityId,
    text: `-${rounded.toLocaleString()}`,
    color: incoming ? '#ff5964' : rounded >= 500 ? '#ffcf5c' : '#63e3ff',
    bold: incoming || rounded >= 350,
    createdAt: now,
    durationMs: 1150,
    jitterX: (Math.random() - 0.5) * 34,
    rawDmg: dmg,
    incoming,
  });
  trim();
}

/** 推入赏金到账飘字（翡翠绿）。 */
export function pushBountyFloater(entityId: number, amount: number, now = Date.now()): void {
  if (amount <= 0) return;
  queue.push({
    entityId,
    text: `+${Math.round(amount).toLocaleString()} 币`,
    color: '#2ee59d',
    bold: true,
    createdAt: now,
    durationMs: 1500,
    jitterX: (Math.random() - 0.5) * 20,
  });
  trim();
}

/** 测试或切星系时清空所有飘字。 */
export function clearFloaters(): void {
  queue.length = 0;
}

export function activeFloaterCount(): number {
  return queue.length;
}

/** 在 2D 太空叠加层上逐帧渲染所有存活飘字。 */
export function drawCombatFloaters(
  ctx: CanvasRenderingContext2D,
  scene: SpaceScene,
  world: World,
  w: number,
  h: number,
  now = Date.now(),
): void {
  if (!queue.length) return;
  ctx.save();
  ctx.textAlign = 'center';
  for (let i = queue.length - 1; i >= 0; i--) {
    const f = queue[i];
    const age = now - f.createdAt;
    if (age >= f.durationMs) {
      queue.splice(i, 1);
      continue;
    }
    const ent = world.entities.get(f.entityId);
    if (!ent) continue;
    const pos = ent.snap.kind === 'ship' || ent.snap.kind === 'wreck' ? renderPos(ent.pred) : ent.snap.motion.pos;
    const p = scene.project(pos, w, h);
    if (!p) continue;

    const progress = age / f.durationMs;
    const alpha = progress < 0.7 ? 1 : Math.max(0, 1 - (progress - 0.7) / 0.3);
    const y = p.y - 24 - progress * 44;
    const x = p.x + f.jitterX;

    ctx.globalAlpha = alpha;
    ctx.font = `${f.bold ? '700 14px' : '600 12px'} "JetBrains Mono", "Noto Sans SC", sans-serif`;
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(4, 9, 16, 0.88)';
    ctx.strokeText(f.text, x, y);
    ctx.fillStyle = f.color;
    ctx.fillText(f.text, x, y);
  }
  ctx.restore();
}
