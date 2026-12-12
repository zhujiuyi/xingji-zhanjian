import type { WarpFlight } from '../game/warpFlight';
import { add, lerp, norm, scale, sub, type Vec3 } from '@xj/shared/math/vec3';

/**
 * 镜头（《操作与界面设计》5.1、5.3）。
 * 舰长视角：绕自己的舰船旋转（左键拖动）、滚轮缩放（舰长 1.35 倍到 100 km）、Home 复位、C 跟踪目标。
 * 指挥视角：从舰船后方拉高到俯视，1 秒过渡；中键拖动平移，滚轮调高度。
 */
export class CameraController {
  yaw = Math.PI;
  private following = true;
  private reframe = true;
  pitch = 0.25;
  dist = 240;
  minDist = 48;
  private defaultDist = 240;
  private flightStart: number | null = null;
  private manual = false;
  private framedPose: { yaw: number; pitch: number; dist: number } | null = null;
  /** 指挥视角：镜头中心相对舰船的平移和高度 */
  cmdPan: Vec3 = { x: 0, y: 0, z: 0 };
  cmdHeight = 60_000;
  /** 0 = 舰长视角，1 = 指挥视角（过渡动画中为中间值） */
  blend = 0;
  targetBlend = 0;
  /** 跟踪的目标（C 键） */
  trackId: number | null = null;
  /** 镜头自动转向的目标角度（跃迁到小行星带后转向带中心；手动旋转即取消） */
  aim: { yaw: number; pitch: number } | null = null;

  get allowArrivalAim(): boolean {
    return !this.manual && this.trackId == null;
  }

  /** 让舰长视角的镜头缓缓转到“从舰船后方看向 dir”（约 1 秒）。 */
  faceDirection(dir: Vec3): void {
    this.aim = facingAngles(dir);
  }

  setShipLength(len: number): void {
    this.following = true;
    this.reframe = true;
    this.minDist = Math.max(len * 1.35, 3);
    this.defaultDist = this.minDist * 2.5;
    this.dist = this.defaultDist;
    this.trackId = null;
    this.aim = null;
    this.flightStart = null;
    this.framedPose = null;
  }

  /** 接手当前画面，拖动的第一帧就从看到的角度开始。 */
  private takeControl(): void {
    if (this.framedPose) {
      const { yaw, pitch, dist } = this.framedPose;
      this.yaw = yaw;
      this.pitch = pitch;
      this.dist = dist;
      this.framedPose = null;
    }
    this.manual = this.flightStart != null;
    this.aim = null;
    this.trackId = null;
  }

  reset(): void {
    this.takeControl();
    this.following = true;
    this.reframe = true;
    this.yaw = Math.PI;
    this.pitch = 0.25;
    this.dist = this.defaultDist;
  }

  rotate(dx: number, dy: number): void {
    this.takeControl();
    this.following = false;
    this.yaw -= dx * 0.005;
    this.pitch = Math.max(-1.45, Math.min(1.45, this.pitch + dy * 0.005));
  }

  /** 舰长默认沿舰尾中线跟随，手动环绕后保留自由视角，Home 恢复。 */
  followHeading(attitude: {yaw: number; pitch: number}, moving: boolean): void {
    if (!this.following || this.trackId != null || this.targetBlend || this.blend || this.aim || (!moving && !this.reframe)) return;
    this.reframe = false;
    this.yaw = attitude.yaw + Math.PI;
    this.pitch = Math.max(-1.43, Math.min(1.43, .25 - attitude.pitch));
  }

  zoom(deltaY: number): void {
    const k = Math.exp(deltaY * 0.0015);
    if (this.targetBlend > 0.5) this.cmdHeight = Math.max(5_000, Math.min(400_000, this.cmdHeight * k));
    else {
      if (this.framedPose) this.takeControl();
      this.dist = Math.max(this.minDist, Math.min(100_000, this.dist * k));
    }
  }

  /** 指挥视角平移（屏幕像素 → 世界米，按高度缩放）。 */
  pan(dx: number, dy: number): void {
    const k = this.cmdHeight / 600;
    const right = { x: Math.cos(this.yaw), y: 0, z: -Math.sin(this.yaw) };
    const fwd = { x: Math.sin(this.yaw), y: 0, z: Math.cos(this.yaw) };
    this.cmdPan = add(this.cmdPan, add(scale(right, -dx * k), scale(fwd, dy * k)));
  }

  /** 推进过渡动画（1 秒）。 */
  update(dt: number): void {
    if (this.aim) {
      const k = 1 - Math.exp(-dt * 4);
      const dyaw = angleDiff(this.aim.yaw, this.yaw);
      this.yaw += dyaw * k;
      this.pitch += (this.aim.pitch - this.pitch) * k;
      if (Math.abs(dyaw) < 1e-3 && Math.abs(this.aim.pitch - this.pitch) < 1e-3) this.aim = null;
    }
    const step = dt / 1.0;
    if (this.blend < this.targetBlend) this.blend = Math.min(this.targetBlend, this.blend + step);
    else if (this.blend > this.targetBlend) this.blend = Math.max(this.targetBlend, this.blend - step);
  }

  /** 计算相机的世界位置、朝向和上方向。 */
  pose(center: Vec3, flight: WarpFlight | null = null, tracked: Vec3 | null = null): { pos: Vec3; look: Vec3; up: Vec3 } {
    if (this.flightStart !== (flight?.start ?? null)) {
      this.flightStart = flight?.start ?? null;
      this.manual = false;
    }
    if (tracked) {
      const target = facingAngles(sub(tracked, center));
      this.yaw = target.yaw;
      this.pitch = target.pitch;
    }
    let { yaw, pitch, dist } = this;
    this.framedPose = null;
    if (flight && !this.manual && !tracked) {
      // 只插值绕舰的角度和半径，镜头不会在转向时穿过舰体。
      const target = facingAngles(flight.direction);
      const t = smooth(flight.framing);
      yaw += angleDiff(target.yaw, yaw) * t;
      pitch += (target.pitch - pitch) * t;
      dist *= Math.pow((this.minDist * 1.56) / dist, t);
      this.framedPose = { yaw, pitch, dist };
    }
    const cp = Math.cos(pitch);
    const away = { x: Math.sin(yaw) * cp, y: Math.sin(pitch), z: Math.cos(yaw) * cp };
    const capPos = add(center, scale(away, dist));
    const capLook = scale(away, -1);
    // 指挥视角：在中心上方俯视（略带倾角，便于看出前后）
    const cmdCenter = add(center, this.cmdPan);
    const tilt = 0.35;
    const back = {
      x: Math.sin(this.yaw) * this.cmdHeight * tilt,
      y: this.cmdHeight,
      z: Math.cos(this.yaw) * this.cmdHeight * tilt,
    };
    const cmdPos = add(cmdCenter, back);
    const t = smooth(this.blend);
    const pos = lerp(capPos, cmdPos, t);
    const look = t === 0 ? capLook : norm(sub(lerp(center, cmdCenter, t), pos));
    return { pos, look, up: { x: 0, y: 1, z: 0 } };
  }
}

const smooth = (t: number): number => t * t * (3 - 2 * t);

/** a − b 换算到 (−π, π]（最短转向） */
export function angleDiff(a: number, b: number): number {
  let d = (a - b) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d <= -Math.PI) d += Math.PI * 2;
  return d;
}

/**
 * 镜头看向 dir 时的 yaw / pitch（镜头在舰船背向 dir 的一侧，略微抬高 0.2 弧度便于看到舰船）。
 * 与 pose() 的偏移公式互逆：offset = (sin yaw · cos pitch, sin pitch, cos yaw · cos pitch) ≈ −dir。
 */
export function facingAngles(dir: Vec3): { yaw: number; pitch: number } {
  const len = Math.hypot(dir.x, dir.y, dir.z) || 1;
  const d = { x: dir.x / len, y: dir.y / len, z: dir.z / len };
  const yaw = Math.atan2(-d.x, -d.z);
  const pitch = Math.max(-1.2, Math.min(1.2, Math.asin(Math.max(-1, Math.min(1, -d.y))) + 0.2));
  return { yaw, pitch };
}

/**
 * 跃迁结束检测：上一帧在跃迁、这一帧不在，且跃迁目标是小行星带 → 返回带编号。
 * warpTarget：跃迁期间记住的目标实体（跃迁结束后指令可能已变成 stop）。
 */
export function warpArrivedAtBelt(
  prevWarping: boolean,
  nowWarping: boolean,
  warpTarget: number | null,
  isBelt: (id: number) => boolean,
): number | null {
  if (!prevWarping || nowWarping || warpTarget == null) return null;
  return isBelt(warpTarget) ? warpTarget : null;
}
