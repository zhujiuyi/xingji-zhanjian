import type { GameServer } from '../game';

/**
 * 探索模块（M4 任务 10）：星系信号刷新（按星域维持总量）、舰载扫描器全向 / 定向、探针投放与回收（寿命 2 小时）、
 * 探测强度与信号强度、显示误差（未定位不下发真实坐标）、站点生成、容器与小游戏（频谱解码、回路复原，服务器出题判定）、掉落、
 * SignalUpdate 推送。消息 ScanSystem 440 ～ MinigameQuit 449。任务 1 只登记空壳。
 */
export function register(game: GameServer): void {
  void game;
}
