import { loadConfigPack } from '@xj/shared/config/pack';
import type { BattleReport, BattleReportSummary } from '@xj/shared/military/types';
import { loadStarMap } from '@xj/shared/world/starMap';

const pack = loadConfigPack();
const map = loadStarMap();

export const MODE_NAME = { numeric: '数值结算', realtime: '实时', mixed: '混合' } as const;
export const OUTCOME_NAME = { win: '胜利', loss: '失利', draw: '平局' } as const;
export const shipName = (k: string) => pack.names[k] ?? k;
export const systemName = (id: number) => map.systems[id]?.name ?? `#${id}`;
export const fmtTime = (t: number) => new Date(t).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
export const fmtDuration = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${s} 秒`;
};

/** 列表一行的结果说明 */
export function summaryText(r: BattleReportSummary): string {
  return `${OUTCOME_NAME[r.outcome]} · 我方损失 ${r.ourLossShips} 艘 · 敌方损失 ${r.theirLossShips} 艘`;
}

type Frame = BattleReport['replay'][number];

/**
 * 回放第 t 秒的画面：在相邻两帧之间按时间插值位置和血量（中队按“方 + 型号 + 序号”对应；新出现的中队直接显示）。
 */
export function frameAt(replay: Frame[], t: number): Frame | null {
  if (!replay.length) return null;
  if (t <= replay[0].t) return replay[0];
  const last = replay[replay.length - 1];
  if (t >= last.t) return last;
  let k = 0;
  while (k < replay.length - 1 && replay[k + 1].t <= t) k++;
  const a = replay[k];
  const b = replay[k + 1];
  const f = (t - a.t) / Math.max(1e-6, b.t - a.t);
  const key = (s: Frame['squads'][number], i: number, list: Frame['squads']) => `${s.side}:${s.typeKey}:${list.slice(0, i).filter((x) => x.side === s.side && x.typeKey === s.typeKey).length}`;
  const prev = new Map(a.squads.map((s, i) => [key(s, i, a.squads), s]));
  return {
    t,
    squads: b.squads.map((s, i) => {
      const p = prev.get(key(s, i, b.squads));
      if (!p) return s;
      return { ...s, x: p.x + (s.x - p.x) * f, y: p.y + (s.y - p.y) * f, hp: p.hp + (s.hp - p.hp) * f, count: f < 1 ? p.count : s.count };
    }),
  };
}

/** 回放总时长（秒） */
export const replayLength = (replay: Frame[]) => (replay.length ? replay[replay.length - 1].t : 0);
