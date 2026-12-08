import type { FactionKey, SkillDef, TrainingConstants } from '@xj/shared/config/types';
import {
  cumulativePoints,
  idleCapOf,
  levelPoints,
  msForPoints,
  newbieBoostApplies,
  newbieBoostUntil,
  pointsForMs,
  trainingSpeedPerHour,
} from '@xj/shared/formulas/skills';
import { SKILL_MAX_LEVEL } from '@xj/shared/skills/types';
import type { LedgerInsert } from './skillsRepo';

/**
 * 现实时间训练的纯计算（《成长、探索与 PvE 设计》1.2、1.6、9“只存队首开始时间 + 已有进度 + 速度，用时间差计算”）。
 * 状态从 settledAt 推进到 now：队首按速度累加训练点，练完一级出队、下一项接着练；队列为空时存进闲置时间点（上限 24 小时的量）；
 * 排上队后闲置时间点自动注入。新手加速期的边界在中途时分段计算。不读写数据库，服务层负责加载和落库。
 */

export interface SkillState {
  level: number;
  points: number;
}

export interface QueueItem {
  skillKey: string;
  targetLevel: number;
  /** 成为队首（开始训练）的时刻；非队首或暂停时为 null */
  startedAt: number | null;
}

export interface TrainCtx {
  t: TrainingConstants;
  skills: Record<string, SkillDef>;
  createdAt: number;
  /** 学识植入体加成（百分数） */
  implantPct: number;
  loyalty: FactionKey | null;
}

export interface TrainState {
  settledAt: number;
  paused: boolean;
  idle: number;
  skills: Map<string, SkillState>;
  queue: QueueItem[];
  ledger: LedgerInsert[];
  completed: { skillKey: string; level: number; at: number }[];
}

export function cloneState(s: TrainState): TrainState {
  return {
    settledAt: s.settledAt,
    paused: s.paused,
    idle: s.idle,
    skills: new Map([...s.skills].map(([k, v]) => [k, { ...v }])),
    queue: s.queue.map((x) => ({ ...x })),
    ledger: [...s.ledger],
    completed: [...s.completed],
  };
}

export function levelsOf(s: TrainState): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of s.skills) out[k] = v.level;
  return out;
}

const diffOf = (ctx: TrainCtx, key: string): number => ctx.skills[key]?.difficulty ?? 1;

/** 队首本级还差多少点（队列为空为 0）。 */
export function headRemaining(ctx: TrainCtx, s: TrainState): number {
  const h = s.queue[0];
  if (!h) return 0;
  const sk = s.skills.get(h.skillKey);
  if (!sk) return 0;
  return Math.max(0, cumulativePoints(ctx.t, diffOf(ctx, h.skillKey), h.targetLevel) - sk.points);
}

/** 队首能否训练：技能已注入、目标等级 = 当前 + 1、前置已达到、路线技能效忠匹配。 */
function headValid(ctx: TrainCtx, s: TrainState): boolean {
  const h = s.queue[0];
  const def = ctx.skills[h.skillKey];
  const sk = s.skills.get(h.skillKey);
  if (!def || !sk) return false;
  if (h.targetLevel !== sk.level + 1 || h.targetLevel > SKILL_MAX_LEVEL) return false;
  if (def.faction && def.faction !== ctx.loyalty) return false;
  for (const need of def.prerequisites) if ((s.skills.get(need.skill)?.level ?? 0) < need.level) return false;
  return true;
}

/** 去掉练不了的队首（已练到、前置被破坏、离开路线势力），新队首从 at 开始。 */
export function normalizeHead(ctx: TrainCtx, s: TrainState, at: number): void {
  while (s.queue.length && !headValid(ctx, s)) s.queue.shift();
  const h = s.queue[0];
  if (h && h.startedAt == null && !s.paused) h.startedAt = at;
}

/**
 * 往队首注入最多 amount 点（一次最多到本级完成，1.7）。练完一级就出队、记 completed，新队首从 at 开始。
 * 写 skill 账户流水（source）。返回实际注入点数。
 */
export function injectIntoHead(ctx: TrainCtx, s: TrainState, amount: number, source: LedgerInsert['source'], at: number, ref?: LedgerInsert['ref']): number {
  const h = s.queue[0];
  if (!h || amount <= 0) return 0;
  const sk = s.skills.get(h.skillKey)!;
  const rem = headRemaining(ctx, s);
  const used = Math.min(rem, Math.floor(amount));
  if (used <= 0) return 0;
  sk.points += used;
  s.ledger.push({ account: 'skill', delta: used, balanceAfter: sk.points, source, skillKey: h.skillKey, countsCap: false, ref, at });
  if (used === rem) {
    sk.level = h.targetLevel;
    s.completed.push({ skillKey: h.skillKey, level: sk.level, at });
    s.queue.shift();
    normalizeHead(ctx, s, at);
  }
  return used;
}

/** 本段 [t, ...) 对队首的速度（点/小时）和该速度的有效截止时刻（新手加速期边界）。 */
function segmentSpeed(ctx: TrainCtx, key: string, targetLevel: number, t: number): { perHour: number; until: number } {
  const boostEnd = newbieBoostUntil(ctx.t, ctx.createdAt);
  const boosted = newbieBoostApplies(ctx.t, diffOf(ctx, key), targetLevel) && t < boostEnd;
  return { perHour: trainingSpeedPerHour(ctx.t, ctx.implantPct, boosted), until: boosted ? boostEnd : Infinity };
}

/** 闲置时间点的速度（不吃新手加速）。 */
const idleSpeed = (ctx: TrainCtx): number => trainingSpeedPerHour(ctx.t, ctx.implantPct, false);

/** 把训练状态从 settledAt 推进到 now（就地修改 s）。 */
export function settle(ctx: TrainCtx, s: TrainState, now: number): void {
  if (now < s.settledAt) return;
  normalizeHead(ctx, s, s.settledAt);
  if (s.paused) {
    s.settledAt = now;
    return;
  }
  // 排上队后，闲置时间点自动注入（1.6）
  while (s.idle > 0 && s.queue.length) {
    const used = injectIntoHead(ctx, s, s.idle, 'idleApply', s.settledAt);
    if (used <= 0) break;
    s.idle -= used;
    s.ledger.push({ account: 'idle', delta: -used, balanceAfter: s.idle, source: 'idleApply', countsCap: false, at: s.settledAt });
  }
  let t = s.settledAt;
  while (t < now) {
    const h = s.queue[0];
    if (!h) {
      const cap = idleCapOf(ctx.t);
      const add = Math.min(pointsForMs(now - t, idleSpeed(ctx)), Math.max(0, cap - s.idle));
      if (add > 0) {
        s.idle += add;
        s.ledger.push({ account: 'idle', delta: add, balanceAfter: s.idle, source: 'realtime', countsCap: false, at: now });
      }
      t = now;
      break;
    }
    const sk = s.skills.get(h.skillKey)!;
    const { perHour, until } = segmentSpeed(ctx, h.skillKey, h.targetLevel, t);
    const segEnd = Math.min(now, until);
    const rem = headRemaining(ctx, s);
    const need = msForPoints(rem, perHour);
    if (t + need <= segEnd) {
      t += need;
      injectIntoHead(ctx, s, rem, 'realtime', t);
      continue;
    }
    const gain = Math.min(pointsForMs(segEnd - t, perHour), rem);
    if (gain > 0) {
      sk.points += gain;
      s.ledger.push({ account: 'skill', delta: gain, balanceAfter: sk.points, source: 'realtime', skillKey: h.skillKey, countsCap: false, at: segEnd });
    }
    if (segEnd < now) {
      t = segEnd; // 新手加速期结束，下一段按普通速度
      continue;
    }
    // 不足一点的零头留到下次（只推进实际用掉的时间）
    t += Math.floor((gain * 3_600_000) / perHour);
    break;
  }
  s.settledAt = t;
}

/** 训练 points 点从 from 开始要多久（考虑新手加速期边界）。 */
function durationFor(ctx: TrainCtx, key: string, targetLevel: number, points: number, from: number): number {
  if (points <= 0) return 0;
  const { perHour, until } = segmentSpeed(ctx, key, targetLevel, from);
  const need = msForPoints(points, perHour);
  if (from + need <= until) return need;
  const done = pointsForMs(until - from, perHour);
  const normal = trainingSpeedPerHour(ctx.t, ctx.implantPct, false);
  return until - from + msForPoints(points - done, normal);
}

/**
 * 队列每项的显示数据（needed = 本级所需 P(L)，done = 本级已有进度，finishAt = 预计完成时刻；暂停时为 null）。
 * 按当前速度从 settledAt 依次推算（不计将来的手动注入）。
 */
export function queueTimeline(ctx: TrainCtx, s: TrainState): { skillKey: string; targetLevel: number; needed: number; done: number; finishAt: number | null; startedAt: number | null }[] {
  const pts = new Map<string, number>();
  for (const [k, v] of s.skills) pts.set(k, v.points);
  let t = s.settledAt;
  return s.queue.map((e) => {
    const d = diffOf(ctx, e.skillKey);
    const needed = levelPoints(ctx.t, d, e.targetLevel);
    const base = cumulativePoints(ctx.t, d, e.targetLevel - 1);
    const have = pts.get(e.skillKey) ?? 0;
    const done = Math.max(0, Math.min(needed, have - base));
    const rem = needed - done;
    pts.set(e.skillKey, base + needed);
    if (s.paused) return { skillKey: e.skillKey, targetLevel: e.targetLevel, needed, done, finishAt: null, startedAt: e.startedAt };
    t += durationFor(ctx, e.skillKey, e.targetLevel, rem, t);
    return { skillKey: e.skillKey, targetLevel: e.targetLevel, needed, done, finishAt: t, startedAt: e.startedAt };
  });
}

/** 队首预计完成时刻（定时扫描用；暂停或空队列为 null）。 */
export function nextFinishAt(ctx: TrainCtx, s: TrainState): number | null {
  if (s.paused || !s.queue.length) return null;
  const h = s.queue[0];
  return s.settledAt + durationFor(ctx, h.skillKey, h.targetLevel, headRemaining(ctx, s), s.settledAt);
}

/** 当前现实训练速度（点/小时，含学识植入体；新手加速按技能另算）。 */
export function baseSpeed(ctx: TrainCtx): number {
  return trainingSpeedPerHour(ctx.t, ctx.implantPct, false);
}
