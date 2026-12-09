/**
 * M4 探索的共享类型：信号与扫描、探针、站点与容器、两个小游戏
 * （《成长、探索与 PvE 设计》3.1～3.5；《宇宙结构与社交设计》7.2；《数据与协议规格》1.6 signal、2.3“任务与探索”）。
 *
 * 可见性约定（M4 全局约束）：
 * - 未定位（强度 < 100%）的信号只下发编号、强度、频段线索和带误差的显示位置，不下发真实坐标；
 * - 小游戏只下发题面和显示用随机种子，答案（密码、还原解）只留在服务器，客户端逐步提交操作。
 *
 * 位置单位 m（星系坐标），探针半径单位 AU（1 AU = formulas/motion 的 AU）。字段只追加不改名。
 */
import type { Vec3 } from '../math/vec3';
import type { ArchiveView } from './archive';
import type { AnomalyQueryResult } from '../pve/types';

/** 频段（3.2）：赤 战斗点、青 数据、金 遗迹、绿 资源点、紫 裂隙入口 / 漂移出口 */
export type SignalBand = 'red' | 'cyan' | 'gold' | 'green' | 'purple';
export const SIGNAL_BANDS: readonly SignalBand[] = ['red', 'cyan', 'gold', 'green', 'purple'];
export const SIGNAL_BAND_NAME: Record<SignalBand, string> = { red: '赤段', cyan: '青段', gold: '金段', green: '绿段', purple: '紫段' };

/** 站点类型（3.3）；anomaly = 异常空间（舰载扫描直接 100%）；mission = 任务信号点（只对接任务的人可见） */
export type SiteKind = 'data' | 'relic' | 'resource' | 'combat' | 'riftEntry' | 'anomaly' | 'mission';

/** 探针扫描半径可选值（AU，3.2） */
export const PROBE_RADII_AU: readonly number[] = [0.5, 1, 2, 4, 8, 16];
/** 一次最多投放 8 个探针，寿命 2 小时（3.2） */
export const PROBE_MAX = 8;

/** 信号强度显示形状（3.2 覆盖探针数 1 / 2 / 3 / ≥4） */
export type SignalEstimate =
  | { shape: 'sphere'; center: Vec3; radius: number }
  | { shape: 'ring'; center: Vec3; normal: Vec3; radius: number; width: number }
  | { shape: 'points'; points: Vec3[]; radius: number }
  | { shape: 'point'; center: Vec3; radius: number };

/** 一个信号在某个角色眼里的样子 */
export interface SignalView {
  id: number;
  /** 显示编号（如 “KXQ-418”） */
  code: string;
  systemId: number;
  /** 强度 0～100（%） */
  strength: number;
  /** 已定位（100%）：可以跃迁过去，才带 kind、name、pos */
  resolved: boolean;
  /** 疑似频段（信号分析 3 级起）或定位后的真实频段 */
  band: SignalBand | null;
  kind?: SiteKind;
  /** 站点名（定位后） */
  name?: string;
  tier?: number;
  /** 真实位置（只有 resolved 才下发） */
  pos?: Vec3;
  /** 未定位时带误差的显示区域（每次扫描重新生成） */
  estimate?: SignalEstimate;
  /** 舰载全向扫描给的大致方向（单位向量） */
  direction?: Vec3;
}

/** 探针 */
export interface ProbeView {
  id: number;
  pos: Vec3;
  radiusAu: number;
  expiresAt: number;
}

/** 舰载全向扫描（ScanSystem）：列出本星系信号，5 秒，冷却 10 秒 */
export interface ScanSystemResult {
  signals: SignalView[];
  /** 下次可扫描时刻（UTC 毫秒） */
  readyAt: number;
}
/** 舰载定向扫描（ScanDirectional）：锥形 5°～360°，距离 0.1～16 AU */
export interface ScanDirectionalPayload {
  dir: Vec3;
  angleDeg: number;
  rangeAu: number;
}
export interface DirectionalHit {
  kind: 'ship' | 'structure' | 'site';
  typeKey: string;
  name: string;
  distanceAu: number;
}
export interface ScanDirectionalResult {
  hits: DirectionalHit[];
  readyAt: number;
}
/** 探针阵型（3.2 操作流程 2） */
export type ProbeFormation = 'cross' | 'compact' | 'plane';
/** ProbeLaunch：按阵型投放（count ≤ 8），以 center 为中心 */
export interface ProbeLaunchPayload {
  formation: ProbeFormation;
  center: Vec3;
  radiusAu: number;
  count?: number;
}
/** ProbeMove：拖动单个探针或整体缩放后提交全部探针的新位置和半径 */
export interface ProbeMovePayload {
  probes: { id: number; pos: Vec3; radiusAu: number }[];
}
/** ScanProbes：用探针扫描一次（8 秒，探针精控每级 −10%；结果用 SignalUpdate 推送） */
export interface ScanProbesPayload {
  /** wide = 宽频；指定频段 = 窄频（选对 ×1.5、选错 ×0.6） */
  band: 'wide' | SignalBand;
}
export interface ScanProbesResult {
  /** 结果出来的时刻（UTC 毫秒） */
  doneAt: number;
}
/** SignalsQuery：本星系我已知的信号和我的探针 */
export interface SignalsView {
  systemId: number;
  anomalies?: AnomalyQueryResult['sites'];
  signals: SignalView[];
  probes: ProbeView[];
  /** 本星系里我能看到的探索站点（已定位并有人进入过的） */
  sites?: SiteView[];
}

/** 站点里的容器（3.3：靠近 2.5 km 内激活破译 / 遗迹勘测模块开始小游戏） */
export interface ContainerView {
  id: number;
  name: string;
  pos: Vec3;
  minigame: MinigameKind;
  state: 'sealed' | 'open' | 'locked' | 'destroyed';
  /** 锁定截止（失败后 10 分钟） */
  lockedUntil: number | null;
  failures: number;
}
export interface ResourceAccessView {
  reserved: boolean;
  canManage: boolean;
  allowed: boolean;
  guestNames?: string[];
}

/** 探索站点（site_state） */
export interface SiteView {
  id: number;
  signalId: number;
  /** 当前已加载的站点信标，可作为正常跃迁指令的目标。 */
  beaconId?: number;
  kind: SiteKind;
  tier: number;
  name: string;
  systemId: number;
  pos: Vec3;
  containers: ContainerView[];
  expiresAt: number;
  access?: ResourceAccessView;
}

export interface TrackingClueView {
  signalId: number;
  systemId: number;
  sourceSystemId: number;
  name: string;
  tier: number;
  depth: number;
  pos: Vec3;
  expiresAt: number;
  beaconId?: number;
}

export interface ExplorationIntel {
  clues: TrackingClueView[];
  archive: ArchiveView;
}

/** 小游戏 */
export type MinigameKind = 'spectrum' | 'circuit';

/** 频谱解码题面（3.4）：长度 N、符文种类 M；答案不下发 */
export interface SpectrumPuzzle {
  kind: 'spectrum';
  length: number;
  symbols: number;
  attemptsMax: number;
  attemptsLeft: number;
  /** 截止时刻（UTC 毫秒，每个容器 120 秒） */
  deadline: number;
  /** 数据破译 3 / 5 级开局揭示的位 */
  revealed: { index: number; symbol: number }[];
  /** 已提交的尝试和反馈：exact = 位置和符文都对，partial = 符文对位置错 */
  history: { guess: number[]; exact: number; partial: number }[];
}

/** 回路复原的一格（3.5） */
export type PipeShape = 'empty' | 'straight' | 'bend' | 'tee' | 'cross' | 'end';
export interface CircuitCell {
  shape: PipeShape;
  /** 顺时针旋转次数 0～3 */
  rot: number;
  locked: boolean;
  damaged: boolean;
  source?: boolean;
  terminal?: boolean;
  /** 当前是否与能源格连通（服务器算） */
  powered: boolean;
}
/** 回路复原题面（3.5）：R×R 盘面，按行优先编号；还原解不下发 */
export interface CircuitPuzzle {
  kind: 'circuit';
  size: number;
  cells: CircuitCell[];
  stepsMax: number;
  stepsLeft: number;
  /** 遗迹勘测模块剩余充能（修复损坏格用） */
  charges: number;
  terminals: number;
  connected: number;
}

/** 小游戏会话（服务器出题，随机种子只用于客户端显示，例如符文图样的排列；不能由种子推出答案） */
export interface MinigameState {
  sessionId: number;
  siteId: number;
  containerId: number;
  seed: number;
  puzzle: SpectrumPuzzle | CircuitPuzzle;
  status: 'playing' | 'success' | 'failed' | 'quit';
  /** 结束时拿到的物品（回路复原收手按比例） */
  loot?: { typeKey: string; quantity: number; runs?: number }[];
}
/** MinigameStart：对容器开始小游戏 */
export interface MinigameStartPayload {
  siteId: number;
  containerId: number;
}
/** MinigameStep：提交一步操作 */
export interface MinigameStepPayload {
  sessionId: number;
  step: { kind: 'guess'; symbols: number[] } | { kind: 'rotate'; cell: number } | { kind: 'repair'; cell: number };
}
/** MinigameQuit：频谱解码 = 放弃（按失败）；回路复原 = 收手（按已连通比例拿物品） */
export interface MinigameQuitPayload {
  sessionId: number;
}

/** SignalUpdate 推送：探针扫描结果、信号出现 / 消失、探针过期 */
export interface SignalUpdatePayload {
  anomalies?: AnomalyQueryResult['sites'];
  systemId: number;
  signals?: SignalView[];
  /** 消失的信号编号 */
  removed?: number[];
  probes?: ProbeView[];
  /** 正在扫描（探针），结果出来的时刻 */
  scanningUntil?: number | null;
  /** 本星系完整的列表，客户端替换已有信号。 */
  complete?: boolean;
  sites?: SiteView[];
}

/** 站点类型 → 频段（3.2） */
export const SITE_BAND: Record<Exclude<SiteKind, 'anomaly' | 'mission'>, SignalBand> = { data: 'cyan', relic: 'gold', resource: 'green', combat: 'red', riftEntry: 'purple' };
