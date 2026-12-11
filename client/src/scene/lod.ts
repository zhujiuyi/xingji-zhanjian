/**
 * LOD 切换阈值（模型在屏幕上的像素高度）：低于 LOD1_PX 换一级低模，低于 LOD2_PX 换二级低模，
 * 低于 ICON_PX 不画模型、只剩 2D 标记层的图标。画质越低，scale 越大（越早换低模）。
 */
export const LOD1_PX = 120;
export const LOD2_PX = 40;
export const ICON_PX = 4;

/**
 * 选 LOD 级别（《技术方案》2 章“LOD：远处用简化模型，再远只显示图标”）。
 * levels = 这个模型共有几级网格（1 = 只有原模型）；返回 -1 表示只显示图标。
 */
export function lodLevel(pixelSize: number, levels: number, scale = 1): number {
  if (pixelSize < ICON_PX * scale) return -1;
  if (levels >= 3 && pixelSize < LOD2_PX * scale) return 2;
  if (levels >= 2 && pixelSize < LOD1_PX * scale) return 1;
  return 0;
}

/** 已加载的级别里离目标级别最近的一个（优先更精细的）；都没加载时返回 -1。 */
export function nearestLoaded(want: number, loaded: readonly boolean[]): number {
  for (let d = 0; d < loaded.length; d++) {
    if (loaded[want - d]) return want - d;
    if (loaded[want + d]) return want + d;
  }
  return -1;
}
