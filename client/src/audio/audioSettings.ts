import { create } from 'zustand';

export interface AudioPrefs {
  muted: boolean;
  /** 总音量 0..1 */
  master: number;
  /** 战斗与交互音效 0..1 */
  sfx: number;
  /** 深空/机库氛围背景音 0..1 */
  bgm: number;
  /** 低血量/敌情告警音开关 */
  alarms: boolean;
}

const STORAGE_KEY = 'xj:audio-settings';

export const DEFAULT_AUDIO_PREFS: AudioPrefs = {
  muted: false,
  master: 0.72,
  sfx: 0.8,
  bgm: 0.34,
  alarms: true,
};

const clamp01 = (v: unknown, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : fallback;

export function loadAudioPrefs(): AudioPrefs {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
    if (!raw) return { ...DEFAULT_AUDIO_PREFS };
    const parsed = JSON.parse(raw) as Partial<AudioPrefs>;
    return {
      muted: typeof parsed.muted === 'boolean' ? parsed.muted : DEFAULT_AUDIO_PREFS.muted,
      master: clamp01(parsed.master, DEFAULT_AUDIO_PREFS.master),
      sfx: clamp01(parsed.sfx, DEFAULT_AUDIO_PREFS.sfx),
      bgm: clamp01(parsed.bgm, DEFAULT_AUDIO_PREFS.bgm),
      alarms: typeof parsed.alarms === 'boolean' ? parsed.alarms : DEFAULT_AUDIO_PREFS.alarms,
    };
  } catch {
    return { ...DEFAULT_AUDIO_PREFS };
  }
}

export function saveAudioPrefs(p: AudioPrefs): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, JSON.stringify(p));
  } catch {
    // 隐私模式或存储受限时忽略持久化错误
  }
}

export function effectiveGain(p: AudioPrefs, channel: 'sfx' | 'bgm' | 'alarm'): number {
  if (p.muted) return 0;
  if (channel === 'alarm' && !p.alarms) return 0;
  const sub = channel === 'bgm' ? p.bgm : p.sfx;
  return Math.max(0, Math.min(1, p.master * sub));
}

interface AudioStore extends AudioPrefs {
  update: (patch: Partial<AudioPrefs>) => void;
  toggleMute: () => void;
  reset: () => void;
}

export const useAudioPrefs = create<AudioStore>((set, get) => ({
  ...loadAudioPrefs(),
  update: (patch) => {
    const cur = get();
    const next: AudioPrefs = {
      muted: patch.muted ?? cur.muted,
      master: patch.master != null ? clamp01(patch.master, cur.master) : cur.master,
      sfx: patch.sfx != null ? clamp01(patch.sfx, cur.sfx) : cur.sfx,
      bgm: patch.bgm != null ? clamp01(patch.bgm, cur.bgm) : cur.bgm,
      alarms: patch.alarms ?? cur.alarms,
    };
    saveAudioPrefs(next);
    set(next);
  },
  toggleMute: () => {
    const cur = get();
    const next: AudioPrefs = { muted: !cur.muted, master: cur.master, sfx: cur.sfx, bgm: cur.bgm, alarms: cur.alarms };
    saveAudioPrefs(next);
    set({ muted: next.muted });
  },
  reset: () => {
    const next = { ...DEFAULT_AUDIO_PREFS };
    saveAudioPrefs(next);
    set(next);
  },
}));
