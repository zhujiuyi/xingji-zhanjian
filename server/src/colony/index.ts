import type { GameServer } from '../game';

/**
 * 殖民地模块（M5 任务 7）：建立与放弃（上限 1 + 行星开发）、指挥中心升级与设施（S12）、浓度图与行星扫描、开采程序与产量
 * （300 × 浓度 × 程序系数 × 产业加成）、按格枯竭与恢复、加工链、仓储上限、发射台与轨道货站转运和出口税（S13 / T）、
 * 准入、每小时结算与惰性补算、NPC 空间站行星加工（S03）。
 * 消息 ColonyQuery 482 ～ OrbitalMove 487；推送 ColonyUpdate 242。任务 1 只登记空壳。
 */
export function register(game: GameServer): void {
  void game;
}
