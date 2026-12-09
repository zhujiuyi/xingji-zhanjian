/**
 * 星图统计数据层（MapStatsQuery = 550）：各星系在线玩家数、近 1 小时玩家舰船被毁数。
 * 只列数量 > 0 的星系；[星系编号, 数量]。
 */
export interface MapStatsView {
  online: [number, number][];
  kills: [number, number][];
  /** 统计时间（UTC 毫秒） */
  at: number;
}

/** 击毁统计的时间窗（毫秒） */
export const MAP_KILL_WINDOW_MS = 3_600_000;
