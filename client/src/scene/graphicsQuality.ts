import { create } from 'zustand';

/**
 * 画质分级（《技术方案》2 章“画质分级：低配电脑自动降低特效”）。
 * 三档：低 / 中 / 高。首次进入按显卡信息自动选；自动模式下进入太空后实测帧率，低于 30 帧自动降一档。
 * 画质跟设备走（同一账号在不同电脑上应不同），所以存在本机 localStorage，不随账号同步。
 */
export type QualityTier = 'low' | 'medium' | 'high';
export const TIER_NAMES: Record<QualityTier, string> = { low: '低', medium: '中', high: '高' };

export interface QualitySettings {
  /** 渲染分辨率倍数（相对 CSS 像素）上限 */
  maxPixelRatio: number;
  /** 抗锯齿（创建渲染器时生效，切换后下次进入游戏生效） */
  antialias: boolean;
  /** LOD 阈值倍数：越大越早换低模、越早只显示图标 */
  lodScale: number;
  /** 舰船模型最远绘制距离（m） */
  shipDrawDist: number;
  /** 小行星最远绘制距离（m） */
  asteroidDrawDist: number;
  /** 同时存在的曳光、爆炸闪光上限 */
  maxTracers: number;
  maxBlasts: number;
  /** 炮弹命中的小闪光 */
  hitFlashes: boolean;
  /** 恒星光晕 */
  starGlow: boolean;
  /** 全屏 HDR Bloom 后处理（仅高画质且 WebGPU 硬件加速下启用，避免拖慢帧率） */
  bloom: boolean;
}

export const TIER_SETTINGS: Record<QualityTier, QualitySettings> = {
  low: {
    maxPixelRatio: 0.75,
    antialias: false,
    lodScale: 2,
    shipDrawDist: 120_000,
    asteroidDrawDist: 250_000,
    maxTracers: 60,
    maxBlasts: 30,
    hitFlashes: false,
    starGlow: false,
    bloom: false,
  },
  medium: {
    maxPixelRatio: 1,
    antialias: true,
    lodScale: 1.4,
    shipDrawDist: 180_000,
    asteroidDrawDist: 400_000,
    maxTracers: 200,
    maxBlasts: 100,
    hitFlashes: true,
    starGlow: true,
    bloom: false,
  },
  high: {
    maxPixelRatio: 1.5,
    antialias: true,
    lodScale: 1,
    shipDrawDist: 250_000,
    asteroidDrawDist: 600_000,
    maxTracers: 600,
    maxBlasts: 300,
    hitFlashes: true,
    starGlow: true,
    bloom: true,
  },
};

/** 实际像素比：设备像素比和画质上限取小。 */
export const pixelRatioFor = (tier: QualityTier, devicePixelRatio: number): number =>
  Math.min(devicePixelRatio || 1, TIER_SETTINGS[tier].maxPixelRatio);

/**
 * 按显卡名称粗分档：软件渲染 → 低；集成显卡、移动芯片 → 中；独立显卡、Apple M 系列 → 高；认不出 → 中。
 */
export function classifyGpu(renderer: string): QualityTier {
  const r = renderer.toLowerCase();
  if (!r) return 'medium';
  if (/swiftshader|llvmpipe|softpipe|software|basic render|microsoft basic/.test(r)) return 'low';
  if (/nvidia|geforce|rtx|gtx|quadro|radeon rx|radeon pro|apple m\d|apple gpu|arc\(tm\)|intel\(r\) arc|\barc a\d/.test(r))
    return 'high';
  if (/intel|uhd|iris|hd graphics|mali|adreno|powervr|apple a\d|radeon\(tm\) graphics|vega \d+ graphics/.test(r))
    return 'medium';
  return 'medium';
}

/** 实测帧率太低时降一档（已是低档则不变）。 */
export function tierAfterFps(tier: QualityTier, fps: number): QualityTier {
  if (fps >= 30) return tier;
  return tier === 'high' ? 'medium' : 'low';
}

const KEY = 'xj:graphics';
const DEVICE_KEY = 'xj:gpu-preference';
export type GpuPreference = 'default' | 'high-performance' | 'low-power';

function loadPreference(): GpuPreference {
  try {
    const value = globalThis.localStorage?.getItem(DEVICE_KEY);
    if (value === 'low-power' || value === 'default') return value;
  } catch {
    /* 不支持持久化时仍可在当前页面切换 */
  }
  return 'high-performance';
}

interface Stored {
  /** auto = 自动选择（可被实测帧率下调）；manual = 玩家手动指定 */
  mode: 'auto' | 'manual';
  tier: QualityTier;
  gpu: string;
}

interface GraphicsState extends Stored {
  preference: GpuPreference;
  selectDevice(preference: GpuPreference): void;
  backend: 'WebGPU' | 'WebGL2' | null;
  reportDevice(gpu: string, backend: 'WebGPU' | 'WebGL2'): void;
  /** 切换画质（手动）；传 'auto' 恢复自动 */
  choose(choice: QualityTier | 'auto'): void;
  /** 自动模式下的实测帧率结果 */
  reportFps(fps: number): void;
  /** 本次运行是否已经测过帧率 */
  probed: boolean;
}

const isTier = (v: unknown): v is QualityTier => v === 'low' || v === 'medium' || v === 'high';

function load(): Stored {
  try {
    const s = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? 'null') as Partial<Stored> | null;
    if (s && isTier(s.tier) && (s.mode === 'auto' || s.mode === 'manual'))
      return { mode: s.mode, tier: s.tier, gpu: String(s.gpu ?? '') };
  } catch {
    // 忽略损坏的存档
  }
  return { mode: 'auto', tier: 'medium', gpu: '' };
}

function save(s: Stored): void {
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify({ mode: s.mode, tier: s.tier, gpu: s.gpu }));
  } catch {
    // 存不下时只影响下次进入
  }
}

/** URL 参数 ?quality=low|medium|high 临时指定画质（测量用，不保存）。 */
function urlOverride(): QualityTier | null {
  const q = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('quality');
  return isTier(q) ? q : null;
}

export const useGraphics = create<GraphicsState>((set, get) => {
  const initial = load();
  let previousGpu = initial.gpu;
  const forced = urlOverride();
  if (!forced) save(initial);
  return {
    ...initial,
    gpu: '',
    backend: null,
    preference: loadPreference(),
    selectDevice(preference) {
      if (get().preference === preference) return;
      try {
        globalThis.localStorage?.setItem(DEVICE_KEY, preference);
      } catch {
        /* 本次会话内生效 */
      }
      set({ preference, gpu: '', backend: null });
    },
    reportDevice(gpu, backend) {
      const state = get();
      const changed = gpu !== previousGpu;
      previousGpu = gpu;
      const tier = state.mode === 'auto' && changed ? classifyGpu(gpu) : state.tier;
      if (!forced) save({ mode: state.mode, tier, gpu });
      set({ gpu, backend, tier, probed: state.mode === 'manual' });
    },
    ...(forced ? { mode: 'manual' as const, tier: forced } : {}),
    probed: !!forced,
    choose(choice) {
      const s = get();
      const next: Stored =
        choice === 'auto'
          ? { mode: 'auto', tier: classifyGpu(s.gpu), gpu: s.gpu }
          : { mode: 'manual', tier: choice, gpu: s.gpu };
      save(next);
      set({ ...next, probed: choice !== 'auto' });
    },
    reportFps(fps) {
      const s = get();
      if (s.mode !== 'auto' || s.probed) return;
      const tier = tierAfterFps(s.tier, fps);
      const next: Stored = { mode: 'auto', tier, gpu: s.gpu };
      save(next);
      set({ ...next, probed: true });
    },
  };
});

export const currentQuality = (): QualitySettings => TIER_SETTINGS[useGraphics.getState().tier];

/**
 * 自动画质的帧率实测：进入太空画面后先等 3 秒（加载、编译着色器），再统计 5 秒平均帧率。
 * 每帧调用 sample(now)，在太空画面以外（机库、全屏地图）调用 reset()。
 */
export class FpsProbe {
  private start = -1;
  private frames = 0;
  constructor(
    private readonly warmupMs = 3000,
    private readonly windowMs = 5000,
  ) {}
  reset(): void {
    this.start = -1;
    this.frames = 0;
  }
  /** 返回测得的平均帧率；还没测完返回 null。 */
  sample(now: number): number | null {
    if (this.start < 0) this.start = now;
    const t = now - this.start;
    if (t < this.warmupMs) return null;
    this.frames++;
    if (t < this.warmupMs + this.windowMs) return null;
    const fps = (this.frames * 1000) / (t - this.warmupMs);
    this.reset();
    return fps;
  }
}
