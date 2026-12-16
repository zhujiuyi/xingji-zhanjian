import { effectiveGain, useAudioPrefs } from './audioSettings';

export type SoundId =
  | 'fire_kinetic'
  | 'fire_laser'
  | 'fire_missile'
  | 'fire_corrosive'
  | 'hit_shield'
  | 'hit_armor'
  | 'explode'
  | 'lock_start'
  | 'lock_done'
  | 'warp_prep'
  | 'warp_enter'
  | 'warp_exit'
  | 'dock'
  | 'undock'
  | 'alarm_shield'
  | 'alarm_armor'
  | 'alarm_hull'
  | 'enemy_alert'
  | 'bounty'
  | 'ui_click'
  | 'notify';

export type AmbientScene = 'none' | 'hangar' | 'space';

/** 同类音效最短触发间隔（ms），避免齐射爆音 */
const THROTTLE_MS: Partial<Record<SoundId, number>> = {
  fire_kinetic: 75,
  fire_laser: 85,
  fire_missile: 110,
  fire_corrosive: 90,
  hit_shield: 90,
  hit_armor: 90,
  explode: 160,
  lock_start: 150,
  lock_done: 150,
  alarm_shield: 4500,
  alarm_armor: 3500,
  alarm_hull: 2600,
  enemy_alert: 6000,
  bounty: 300,
  ui_click: 40,
  notify: 400,
};

const ALARM_SOUNDS = new Set<SoundId>(['alarm_shield', 'alarm_armor', 'alarm_hull', 'enemy_alert']);

class SoundEngine {
  private ctx: AudioContext | null = null;
  private noiseBuf: AudioBuffer | null = null;
  private lastPlayed = new Map<SoundId, number>();
  private unlocked = false;
  private ambientMode: AmbientScene = 'none';
  private ambientGain: GainNode | null = null;
  private ambientNodes: AudioNode[] = [];

  constructor() {
    if (typeof window !== 'undefined') {
      const unlock = () => {
        this.ensureContext();
        if (this.ctx && this.ctx.state === 'suspended') {
          void this.ctx.resume().then(() => this.syncAmbient());
        } else {
          this.syncAmbient();
        }
        this.unlocked = true;
      };
      window.addEventListener('pointerdown', unlock, { passive: true });
      window.addEventListener('keydown', unlock, { passive: true });
      useAudioPrefs.subscribe(() => this.syncAmbient());
    }
  }

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    if (!this.ctx) {
      const Ctor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      try {
        this.ctx = new Ctor();
      } catch {
        return null;
      }
    }
    return this.ctx;
  }

  private getNoiseBuffer(ctx: AudioContext): AudioBuffer {
    if (this.noiseBuf && this.noiseBuf.sampleRate === ctx.sampleRate) return this.noiseBuf;
    const len = ctx.sampleRate * 1.2;
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    this.noiseBuf = buf;
    return buf;
  }

  /** 切换深空/机库环境氛围合成器（平滑淡入淡出） */
  setAmbient(scene: AmbientScene): void {
    if (this.ambientMode === scene && this.ambientGain) return;
    this.ambientMode = scene;
    this.syncAmbient();
  }

  private stopAmbientNodes(): void {
    for (const n of this.ambientNodes) {
      try {
        if ('stop' in n && typeof (n as OscillatorNode).stop === 'function') (n as OscillatorNode).stop();
        n.disconnect();
      } catch {
        // 忽略已停止节点
      }
    }
    this.ambientNodes = [];
    this.ambientGain = null;
  }

  private syncAmbient(): void {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;
    const gainVal = effectiveGain(useAudioPrefs.getState(), 'bgm');
    if (this.ambientMode === 'none' || gainVal <= 0.001) {
      if (this.ambientGain) {
        const g = this.ambientGain;
        g.gain.cancelScheduledValues(ctx.currentTime);
        g.gain.setTargetAtTime(0.0001, ctx.currentTime, 0.25);
        window.setTimeout(() => {
          if (this.ambientGain === g && (this.ambientMode === 'none' || effectiveGain(useAudioPrefs.getState(), 'bgm') <= 0.001)) {
            this.stopAmbientNodes();
          }
        }, 900);
      }
      return;
    }
    if (!this.ambientGain) {
      const master = ctx.createGain();
      master.gain.setValueAtTime(0.0001, ctx.currentTime);
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = this.ambientMode === 'space' ? 420 : 210;
      filter.Q.value = 1.4;

      // 慢速 LFO 调制滤波器，营造深空星海呼吸感
      const lfo = ctx.createOscillator();
      const lfoGain = ctx.createGain();
      lfo.type = 'sine';
      lfo.frequency.value = this.ambientMode === 'space' ? 0.065 : 0.11;
      lfoGain.gain.value = this.ambientMode === 'space' ? 140 : 45;
      lfo.connect(lfoGain).connect(filter.frequency);

      // 双和声无人机泛音（太空：D2+A2+F#3 冷调；机库：C2+G2 沉稳轮机底音）
      const freqs = this.ambientMode === 'space' ? [73.42, 110.0, 146.83] : [65.41, 98.0];
      const nodes: AudioNode[] = [master, filter, lfo, lfoGain];
      freqs.forEach((f, idx) => {
        const osc = ctx.createOscillator();
        const sub = ctx.createGain();
        osc.type = idx === 0 ? 'triangle' : 'sine';
        osc.frequency.value = f;
        osc.detune.value = idx === 1 ? 4 : -3;
        sub.gain.value = idx === 0 ? 0.55 : 0.28;
        osc.connect(sub).connect(filter);
        osc.start();
        nodes.push(osc, sub);
      });
      filter.connect(master).connect(ctx.destination);
      lfo.start();
      this.ambientNodes = nodes;
      this.ambientGain = master;
    }
    this.ambientGain.gain.cancelScheduledValues(ctx.currentTime);
    this.ambientGain.gain.setTargetAtTime(gainVal * 0.11, ctx.currentTime, 0.45);
  }

  /** 播放指定科幻音效（自动限流并遵循音量配置） */
  play(id: SoundId, opts?: { force?: boolean; scale?: number }): boolean {
    const prefs = useAudioPrefs.getState();
    const channel = ALARM_SOUNDS.has(id) ? 'alarm' : 'sfx';
    const baseGain = effectiveGain(prefs, channel) * (opts?.scale ?? 1);
    if (baseGain <= 0.001) return false;

    const nowMs = Date.now();
    const minGap = opts?.force ? 0 : (THROTTLE_MS[id] ?? 0);
    if (minGap > 0 && nowMs - (this.lastPlayed.get(id) ?? 0) < minGap) return false;
    this.lastPlayed.set(id, nowMs);

    const ctx = this.ensureContext();
    if (!ctx) return false;
    if (ctx.state === 'suspended') {
      if (!this.unlocked && !opts?.force) return false;
      void ctx.resume();
    }

    const t = ctx.currentTime;
    const jitter = 0.96 + Math.random() * 0.08;
    const g = Math.min(0.65, baseGain * 0.36);

    switch (id) {
      case 'fire_kinetic':
        this.tone(ctx, 'triangle', 175 * jitter, 58, t, 0.08, g * 1.15);
        this.noise(ctx, 'bandpass', 1100 * jitter, 1.4, t, 0.065, g * 0.85);
        break;
      case 'fire_laser':
        this.tone(ctx, 'sawtooth', 980 * jitter, 250, t, 0.12, g * 0.62, 2200);
        this.tone(ctx, 'sine', 1650 * jitter, 520, t, 0.09, g * 0.35);
        break;
      case 'fire_missile':
        this.noise(ctx, 'bandpass', 1800 * jitter, 2.2, t, 0.24, g * 0.72);
        this.tone(ctx, 'sine', 240, 620 * jitter, t, 0.18, g * 0.45);
        break;
      case 'fire_corrosive':
        this.noise(ctx, 'bandpass', 640 * jitter, 3.2, t, 0.14, g * 0.75);
        this.tone(ctx, 'square', 220 * jitter, 130, t, 0.11, g * 0.35, 900);
        break;
      case 'hit_shield':
        this.tone(ctx, 'sine', 780 * jitter, 1320, t, 0.09, g * 0.52);
        break;
      case 'hit_armor':
        this.tone(ctx, 'triangle', 140 * jitter, 55, t, 0.1, g * 0.75);
        this.noise(ctx, 'lowpass', 720, 1.0, t, 0.07, g * 0.5);
        break;
      case 'explode':
        this.tone(ctx, 'sine', 88 * jitter, 28, t, 0.62, g * 1.35);
        this.noise(ctx, 'lowpass', 950, 0.8, t, 0.65, g * 1.1);
        break;
      case 'lock_start':
        this.tone(ctx, 'sine', 640, 720, t, 0.055, g * 0.42);
        break;
      case 'lock_done':
        this.tone(ctx, 'sine', 880, 880, t, 0.055, g * 0.48);
        this.tone(ctx, 'sine', 1175, 1175, t + 0.065, 0.075, g * 0.52);
        break;
      case 'warp_prep':
        this.tone(ctx, 'sine', 120, 340, t, 0.45, g * 0.6);
        break;
      case 'warp_enter':
        this.tone(ctx, 'sawtooth', 90, 420, t, 0.48, g * 0.75, 900);
        this.noise(ctx, 'bandpass', 520, 1.1, t, 0.52, g * 0.75);
        break;
      case 'warp_exit':
        this.tone(ctx, 'sine', 340, 76, t, 0.36, g * 0.7);
        this.noise(ctx, 'lowpass', 620, 1.0, t, 0.25, g * 0.45);
        break;
      case 'dock':
        this.tone(ctx, 'triangle', 260, 130, t, 0.22, g * 0.55);
        this.noise(ctx, 'bandpass', 900, 1.8, t + 0.05, 0.18, g * 0.42);
        break;
      case 'undock':
        this.noise(ctx, 'bandpass', 720, 1.6, t, 0.2, g * 0.45);
        this.tone(ctx, 'triangle', 110, 290, t + 0.04, 0.28, g * 0.55);
        break;
      case 'alarm_shield':
        this.tone(ctx, 'sine', 760, 620, t, 0.13, g * 0.55);
        this.tone(ctx, 'sine', 760, 620, t + 0.18, 0.13, g * 0.55);
        break;
      case 'alarm_armor':
        this.tone(ctx, 'sawtooth', 540, 420, t, 0.14, g * 0.5, 1400);
        this.tone(ctx, 'sawtooth', 540, 420, t + 0.18, 0.14, g * 0.5, 1400);
        break;
      case 'alarm_hull':
        this.tone(ctx, 'square', 440, 320, t, 0.12, g * 0.52, 1200);
        this.tone(ctx, 'square', 660, 480, t + 0.14, 0.14, g * 0.56, 1400);
        this.tone(ctx, 'square', 440, 320, t + 0.3, 0.14, g * 0.52, 1200);
        break;
      case 'enemy_alert':
        this.tone(ctx, 'triangle', 920, 1180, t, 0.08, g * 0.55);
        this.tone(ctx, 'triangle', 920, 1180, t + 0.12, 0.09, g * 0.58);
        break;
      case 'bounty':
        this.tone(ctx, 'sine', 988, 988, t, 0.06, g * 0.42);
        this.tone(ctx, 'sine', 1318, 1318, t + 0.065, 0.11, g * 0.48);
        break;
      case 'notify':
        this.tone(ctx, 'sine', 660, 880, t, 0.085, g * 0.38);
        break;
      case 'ui_click':
        this.tone(ctx, 'sine', 1200, 900, t, 0.025, g * 0.25);
        break;
    }
    return true;
  }

  private tone(
    ctx: AudioContext,
    type: OscillatorType,
    f0: number,
    f1: number,
    start: number,
    dur: number,
    peak: number,
    lowpassHz?: number,
  ): void {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(20, f0), start);
    if (f1 !== f0) osc.frequency.exponentialRampToValueAtTime(Math.max(20, f1), start + dur);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.linearRampToValueAtTime(peak, start + Math.min(0.012, dur * 0.2));
    gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);

    if (lowpassHz) {
      const flt = ctx.createBiquadFilter();
      flt.type = 'lowpass';
      flt.frequency.value = lowpassHz;
      osc.connect(flt).connect(gain).connect(ctx.destination);
    } else {
      osc.connect(gain).connect(ctx.destination);
    }
    osc.start(start);
    osc.stop(start + dur + 0.02);
  }

  private noise(
    ctx: AudioContext,
    filterType: BiquadFilterType,
    freq: number,
    q: number,
    start: number,
    dur: number,
    peak: number,
  ): void {
    const src = ctx.createBufferSource();
    src.buffer = this.getNoiseBuffer(ctx);
    const flt = ctx.createBiquadFilter();
    flt.type = filterType;
    flt.frequency.setValueAtTime(freq, start);
    flt.Q.value = q;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(peak, start);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
    src.connect(flt).connect(gain).connect(ctx.destination);
    src.start(start);
    src.stop(start + dur + 0.02);
  }
}

export const soundEngine = new SoundEngine();
