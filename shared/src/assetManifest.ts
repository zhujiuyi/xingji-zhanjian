/**
 * 素材清单 client/public/assets/manifest.json 的格式（tools/src/importAssets.ts 生成，《技术方案》3.10）。
 * 路径都相对 /assets/。
 */
export type AttachPoint = [number, number, number];
/** sRGB colours keyed by named material slots of the shared model. */
export interface Livery { coat: number; band: number; flux: number; lamp: number }

export interface AssetManifest {
  /** 模型名 → 减面后的原模型（.glb，KTX2 贴图 + Meshopt 压缩；原点在包围盒中心，舰船最长边已缩放到配置长度） */
  models: Record<string, string>;
  textures: Record<string, string>;
  icons: Record<string, string>;
  missing: string[];
  /** 模型名 → 低模路径；下标 0 = 一级低模（`<name>_lod1.glb`），1 = 二级低模（`<name>_lod2.glb`） */
  lods?: Record<string, string[]>;
  liveries?: Record<string, Livery>;
  /**
   * 模型名 → 挂点（导入后模型坐标系：上 +Y、舰首 +Z、原点在包围盒中心，单位米，已含校正旋转与缩放）。
   * weapons = 武器开火点，engines = 引擎尾焰点。
   */
  attachPoints?: Record<string, { weapons: AttachPoint[]; engines: AttachPoint[] }>;
}
