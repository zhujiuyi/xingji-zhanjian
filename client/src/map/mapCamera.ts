import { MAP_FOV, visibleHeight } from './levels';

/** 地图场景坐标（three.js 约定，Y 向上）：星图 (东, 北, 上) → (x, 上, −北)。 */
export interface V3 {
  x: number;
  y: number;
  z: number;
}

const MIN_PITCH = (12 * Math.PI) / 180;
const MAX_PITCH = (89 * Math.PI) / 180;
/** 2D 时相机几乎垂直向下看（留一点角度避免 lookAt 退化）。 */
const FLAT_PITCH = (89.4 * Math.PI) / 180;
export const MIN_DISTANCE = 1.2;
export const MAX_DISTANCE = 420;

/**
 * 地图轨道相机（6.1）：围绕目标点旋转、平移、连续缩放；所有改动先写进目标值，每帧平滑逼近。
 * 2D 时俯仰锁定为垂直向下、北朝上，左键拖动改为平移。
 */
export class MapCamera {
  target: V3 = { x: 0, y: 0, z: 0 };
  distance = 190;
  yaw = 0;
  pitch = (62 * Math.PI) / 180;
  goalTarget: V3 = { x: 0, y: 0, z: 0 };
  goalDistance = 190;
  goalYaw = 0;
  goalPitch = (62 * Math.PI) / 180;
  flat = false;
  private pitch3d = (62 * Math.PI) / 180;

  setFlat(flat: boolean): void {
    if (flat === this.flat) return;
    this.flat = flat;
    if (flat) {
      this.pitch3d = this.goalPitch;
      this.goalPitch = FLAT_PITCH;
      this.goalYaw = Math.round(this.goalYaw / (Math.PI * 2)) * Math.PI * 2;
    } else this.goalPitch = this.pitch3d;
  }

  rotate(dx: number, dy: number): void {
    if (this.flat) return;
    this.goalYaw -= dx * 0.006;
    this.goalPitch = Math.max(MIN_PITCH, Math.min(MAX_PITCH, this.goalPitch + dy * 0.006));
  }

  /** 屏幕拖动 (dx, dy) 像素平移，viewH 是视口高度（像素）。 */
  pan(dx: number, dy: number, viewH: number): void {
    const u = visibleHeight(this.goalDistance, MAP_FOV) / Math.max(1, viewH);
    const c = Math.cos(this.goalYaw);
    const s = Math.sin(this.goalYaw);
    // 右方向 (cos, 0, −sin)；屏幕上方投到地面 (−sin, 0, −cos)
    this.goalTarget = {
      x: this.goalTarget.x - c * dx * u - s * dy * u,
      y: this.goalTarget.y,
      z: this.goalTarget.z + s * dx * u - c * dy * u,
    };
  }

  zoom(deltaY: number): void {
    this.goalDistance = Math.max(MIN_DISTANCE, Math.min(MAX_DISTANCE, this.goalDistance * Math.exp(deltaY * 0.0012)));
  }

  flyTo(target: V3, distance: number): void {
    this.goalTarget = { ...target };
    this.goalDistance = Math.max(MIN_DISTANCE, Math.min(MAX_DISTANCE, distance));
  }

  /** 立即到位（第一次打开地图时用）。 */
  snap(): void {
    this.target = { ...this.goalTarget };
    this.distance = this.goalDistance;
    this.yaw = this.goalYaw;
    this.pitch = this.goalPitch;
  }

  update(dt: number): void {
    const k = 1 - Math.exp(-dt * 9);
    this.target = {
      x: this.target.x + (this.goalTarget.x - this.target.x) * k,
      y: this.target.y + (this.goalTarget.y - this.target.y) * k,
      z: this.target.z + (this.goalTarget.z - this.target.z) * k,
    };
    // 距离按对数插值，远近缩放手感一致
    this.distance = Math.exp(Math.log(this.distance) + (Math.log(this.goalDistance) - Math.log(this.distance)) * k);
    this.yaw += (this.goalYaw - this.yaw) * k;
    this.pitch += (this.goalPitch - this.pitch) * k;
  }

  /** 相机位置（目标点 + 球坐标偏移）。 */
  position(): V3 {
    const cp = Math.cos(this.pitch);
    return {
      x: this.target.x + this.distance * cp * Math.sin(this.yaw),
      y: this.target.y + this.distance * Math.sin(this.pitch),
      z: this.target.z + this.distance * cp * Math.cos(this.yaw),
    };
  }

  /** 正在动画中（目标值和当前值还有差距）。 */
  moving(): boolean {
    return (
      Math.abs(this.goalDistance - this.distance) / this.distance > 1e-3 ||
      Math.hypot(this.goalTarget.x - this.target.x, this.goalTarget.z - this.target.z) > this.distance * 1e-3
    );
  }
}
