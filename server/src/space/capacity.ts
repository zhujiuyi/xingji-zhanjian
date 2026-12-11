import type { RealtimeConfig } from '@xj/shared/config/types';

/** 配置缺省时的兜底值（与 config/realtime/constants.yaml 初值一致）。 */
export const DEFAULT_REALTIME: RealtimeConfig = {
  npcEntityCap: 300,
  timeDilation: { stepBudgetMs: 300, minFactor: 0.1, recoverPerStep: 0.05, recoverBelow: 0.8, smoothing: 0.5 },
};

/**
 * 场外排队的一批 NPC 增援（《技术方案》3.5）。
 * admit 在有空位时由星系在模拟步开头调用，负责把这批实体放进场；返回 false 表示这批已作废（如所属战斗已收回），不占位。
 */
export interface ReinforcementTicket {
  /** 这批要进场的实体数 */
  readonly count: number;
  readonly label: string;
  readonly admit: () => boolean | void;
  cancelled: boolean;
  /** 排队开始时的星系时间 */
  readonly queuedAt: number;
}

/**
 * 单场 NPC 数量上限的场外队列：先来后到，队首放得下才放（不插队），一步内能放几批放几批。
 * 场上一个 NPC 都没有时，队首即使超过上限也放行，避免一支超大中队永远进不了场。
 */
export class ReinforcementQueue {
  private readonly pending: ReinforcementTicket[] = [];

  get size(): number {
    return this.pending.reduce((n, t) => n + (t.cancelled ? 0 : 1), 0);
  }

  /** 排队中的实体总数 */
  get queuedEntities(): number {
    return this.pending.reduce((n, t) => n + (t.cancelled ? 0 : t.count), 0);
  }

  /** 前面还有没有人在排（作废的不算） */
  get busy(): boolean {
    return this.pending.some((t) => !t.cancelled);
  }

  push(ticket: ReinforcementTicket): void {
    this.pending.push(ticket);
  }

  /** 按空位放行；返回本次进场的批数。 */
  admit(room: () => number, fieldEmpty: () => boolean): number {
    let admitted = 0;
    while (this.pending.length) {
      const head = this.pending[0];
      if (head.cancelled) {
        this.pending.shift();
        continue;
      }
      if (head.count > room() && !fieldEmpty()) break;
      this.pending.shift();
      if (head.admit() !== false) admitted++;
    }
    return admitted;
  }

  clear(): void {
    for (const t of this.pending) t.cancelled = true;
    this.pending.length = 0;
  }
}

/**
 * 战斗降速控制器（时间膨胀，《技术方案》3.5）：按平滑后的单步耗时调整本星系的模拟时间流速。
 * 超预算时按“预算 / 耗时”成比例放慢；低于预算一定比例后每步回升一点，直到 1.0。
 */
export class TimeDilation {
  factor = 1;
  private avgMs: number | null = null;

  constructor(private readonly cfg: () => RealtimeConfig['timeDilation']) {}

  /** 平滑后的单步耗时（毫秒，还没有样本时为 0） */
  get averageMs(): number {
    return this.avgMs ?? 0;
  }

  /** 记一步的实际耗时，返回下一步要用的系数。 */
  observe(durationMs: number): number {
    const c = this.cfg();
    const ms = Math.max(0, durationMs);
    this.avgMs = this.avgMs == null ? ms : this.avgMs + (ms - this.avgMs) * c.smoothing;
    if (this.avgMs > c.stepBudgetMs) {
      this.factor = Math.max(c.minFactor, this.factor * (c.stepBudgetMs / this.avgMs));
    } else if (this.avgMs < c.stepBudgetMs * c.recoverBelow && this.factor < 1) {
      this.factor = Math.min(1, this.factor + c.recoverPerStep);
    }
    // 两位小数：下发和日志一致，星系时钟也不会积累过细的浮点尾数
    this.factor = Math.round(this.factor * 100) / 100;
    return this.factor;
  }

  reset(): void {
    this.factor = 1;
    this.avgMs = null;
  }
}

/** 协议里的降速字段：只在真正降速时下发（缺省 = 1）。 */
export function dilationField(factor: number | undefined): { dilation?: number } {
  return factor != null && factor < 1 ? { dilation: Math.round(factor * 100) / 100 } : {};
}
