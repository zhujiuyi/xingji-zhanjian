/**
 * 地图缩放层级（《操作与界面设计》6.2）。缩放是连续的，层级只决定显示多少细节：
 * 宇宙 → 星域（滚轮拉近到星域占屏幕一半以上，或双击星域）→ 星系内部（双击星系）。
 * 这里只放纯函数，供渲染循环和测试共用。
 */
export type MapLevel = 'universe' | 'region' | 'system';

/** 星域直径占可见高度的比例达到这个值时进入星域层。 */
export const REGION_ENTER_FRACTION = 0.5;
/** 退回宇宙层的比例（略低于进入值，避免在阈值附近来回闪）。 */
export const REGION_EXIT_FRACTION = 0.45;
/** 星系内部示意图的半径（ly，不按真实比例）。 */
export const INTERIOR_RADIUS = 1.6;
/** 进入星系内部时相机到星系的距离（ly）。 */
export const SYSTEM_VIEW_DISTANCE = INTERIOR_RADIUS * 4.2;
/** 在星系内部层把相机拉远超过这个距离（ly）就回到星域层。 */
export const SYSTEM_EXIT_DISTANCE = 18;
/** 相机竖直视角（度）。 */
export const MAP_FOV = 50;

/** 相机在 distance 处、竖直视角 fovDeg 时，看到的画面高度（ly）。 */
export function visibleHeight(distance: number, fovDeg = MAP_FOV): number {
  return 2 * distance * Math.tan((fovDeg * Math.PI) / 360);
}

/** 直径为 diameter 的物体占画面高度的比例。 */
export function screenFraction(diameter: number, distance: number, fovDeg = MAP_FOV): number {
  const h = visibleHeight(distance, fovDeg);
  return h > 0 ? diameter / h : Infinity;
}

/** 想让直径 diameter 的物体占画面 fraction 时的相机距离。 */
export function distanceForFraction(diameter: number, fraction: number, fovDeg = MAP_FOV): number {
  return diameter / fraction / (2 * Math.tan((fovDeg * Math.PI) / 360));
}

/**
 * 按缩放判定层级。
 * - 星系内部只能双击进入；进入后相机距离不超过 SYSTEM_EXIT_DISTANCE 时保持，拉远就回到星域层（再按比例判定）。
 * - 宇宙 ↔ 星域：看相机所对星域占画面的比例，带回差。
 */
export function zoomLevel(prev: MapLevel, regionFraction: number, distance: number): MapLevel {
  if (prev === 'system' && distance <= SYSTEM_EXIT_DISTANCE) return 'system';
  const threshold = prev === 'universe' ? REGION_ENTER_FRACTION : REGION_EXIT_FRACTION;
  return regionFraction >= threshold ? 'region' : 'universe';
}

/** 返回上一层（Backspace）。 */
export function parentLevel(level: MapLevel): MapLevel {
  return level === 'system' ? 'region' : 'universe';
}
