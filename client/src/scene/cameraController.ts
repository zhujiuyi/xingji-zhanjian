import { add, lerp, norm, scale, sub, type Vec3 } from '@xj/shared/math/vec3';

/**
 * 镜头（《操作与界面设计》5.1、5.3）。
 * 舰长视角：绕自己的舰船旋转（左键拖动）、滚轮缩放（舰长 1.2 倍到 100 km）、Home 复位、C 跟踪目标。
 * 指挥视角：从舰船后方拉高到俯视，1 秒过渡；中键拖动平移，滚轮调高度。
 */
export class CameraController {
  yaw = Math.PI * 0.85;
  pitch = 0.25;
  dist = 1_500;
  minDist = 100;
  /** 指挥视角：镜头中心相对舰船的平移和高度 */
  cmdPan: Vec3 = { x: 0, y: 0, z: 0 };
  cmdHeight = 60_000;
  /** 0 = 舰长视角，1 = 指挥视角（过渡动画中为中间值） */
  blend = 0;
  targetBlend = 0;
  /** 跟踪的目标（C 键） */
  trackWorld: Vec3 | null = null;

  setShipLength(len: number): void {
    this.minDist = len * 1.2;
    if (this.dist < this.minDist) this.dist = this.minDist * 3;
  }

  reset(): void {
    this.yaw = Math.PI * 0.85;
    this.pitch = 0.25;
    this.dist = Math.max(this.minDist * 4, 1_500);
  }

  rotate(dx: number, dy: number): void {
    this.yaw -= dx * 0.005;
    this.pitch = Math.max(-1.45, Math.min(1.45, this.pitch + dy * 0.005));
  }

  zoom(deltaY: number): void {
    const k = Math.exp(deltaY * 0.0015);
    if (this.targetBlend > 0.5) this.cmdHeight = Math.max(5_000, Math.min(400_000, this.cmdHeight * k));
    else this.dist = Math.max(this.minDist, Math.min(100_000, this.dist * k));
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
    const step = dt / 1.0;
    if (this.blend < this.targetBlend) this.blend = Math.min(this.targetBlend, this.blend + step);
    else if (this.blend > this.targetBlend) this.blend = Math.max(this.targetBlend, this.blend - step);
  }

  /** 计算相机的世界位置、朝向和上方向。 */
  pose(center: Vec3): { pos: Vec3; look: Vec3; up: Vec3 } {
    const cp = Math.cos(this.pitch);
    const offset = { x: Math.sin(this.yaw) * cp * this.dist, y: Math.sin(this.pitch) * this.dist, z: Math.cos(this.yaw) * cp * this.dist };
    let capPos = add(center, offset);
    let capLook = norm(sub(center, capPos));
    if (this.trackWorld) {
      // 跟踪：目标始终出现在自己舰船后方（镜头在舰船背向目标的一侧）
      const away = norm(sub(center, this.trackWorld));
      capPos = add(center, add(scale(away, this.dist), { x: 0, y: this.dist * 0.25, z: 0 }));
      capLook = norm(sub(this.trackWorld, capPos));
    }
    // 指挥视角：在中心上方俯视（略带倾角，便于看出前后）
    const cmdCenter = add(center, this.cmdPan);
    const tilt = 0.35;
    const back = { x: Math.sin(this.yaw) * this.cmdHeight * tilt, y: this.cmdHeight, z: Math.cos(this.yaw) * this.cmdHeight * tilt };
    const cmdPos = add(cmdCenter, back);
    const cmdLook = norm(sub(cmdCenter, cmdPos));
    const t = smooth(this.blend);
    const pos = lerp(capPos, cmdPos, t);
    const look = norm(lerp(capLook, cmdLook, t));
    return { pos, look, up: { x: 0, y: 1, z: 0 } };
  }
}

const smooth = (t: number): number => t * t * (3 - 2 * t);
