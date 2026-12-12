import { createHash } from 'node:crypto';
import { type Document, getBounds, Node, NodeIO, Primitive, type Texture } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTTextureWebP, KHRTextureBasisu } from '@gltf-transform/extensions';
import {
  clearNodeTransform,
  cloneDocument,
  dedup,
  flatten,
  getTextureColorSpace,
  listTextureSlots,
  meshopt,
  prune,
  simplify,
  transformMesh,
  weld,
} from '@gltf-transform/functions';
import { encodeToKTX2 } from 'ktx2-encoder';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';
import sharp from 'sharp';
import {
  type AttachEntry,
  type AttachPoints,
  type AttachSource,
  autoAttachPoints,
  type Bounds,
  boundsSize,
  capRatio,
  identity,
  lodTarget,
  type Mat4,
  type ModelCorrection,
  multiply,
  normalizeMatrix,
  resolveAttachPoints,
  rotationMatrix,
  topSurfaceY,
  type Vec3,
} from './modelMath';

/**
 * 单个 .glb 的导入流水线（《技术方案》3.10）：
 * 展平层级并烘焙节点变换 → 模型校正旋转 → 原点移到包围盒中心、按配置长度缩放 → 焊接 → 超过面数上限时减面 →
 * 生成两级低模 → 贴图限制在 2048 以内并转 KTX2（KHR_texture_basisu）→ Meshopt 几何压缩（EXT_meshopt_compression）。
 */

/**
 * 两级低模：相对减面后模型的目标比例、最少保留面数（小模型不再减得过狠）、允许误差（模型半径的比例），以及贴图缩放比例。
 */
export const LOD_LEVELS = [
  { ratio: 0.5, minTriangles: 400, error: 0.05, textureScale: 0.5 },
  { ratio: 0.15, minTriangles: 150, error: 0.25, textureScale: 0.25 },
] as const;
export const MAX_TEXTURE_SIZE = 2048;

export interface PipelineOptions {
  ktx2: boolean;
  meshopt: boolean;
}

export interface ModelJob {
  name: string;
  src: string;
  budget: number;
  /** 最长边缩放到的长度（米）；为空只居中不缩放 */
  targetLength: number | null;
  weaponCount: number;
  engines: boolean;
  correction?: ModelCorrection;
  attach?: AttachEntry;
}

export interface ModelResult {
  base: Uint8Array;
  lods: Uint8Array[];
  stats: {
    trianglesSource: number;
    trianglesBase: number;
    trianglesLods: number[];
    /** 导入后的包围盒尺寸（米，x / y / z） */
    size: Vec3;
    scale: number;
    textures: number;
    textureFormat: 'ktx2' | 'webp' | 'original' | 'mixed' | 'none';
    attachSource: { weapons: AttachSource; engines: AttachSource };
  };
  attach: AttachPoints;
}

let ioPromise: Promise<NodeIO> | null = null;
function getIO(): Promise<NodeIO> {
  ioPromise ??= (async () => {
    await Promise.all([MeshoptDecoder.ready, MeshoptEncoder.ready, MeshoptSimplifier.ready]);
    return new NodeIO()
      .registerExtensions(ALL_EXTENSIONS)
      .registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder });
  })();
  return ioPromise;
}

export function countTriangles(doc: Document): number {
  let n = 0;
  for (const mesh of doc.getRoot().listMeshes())
    for (const prim of mesh.listPrimitives()) {
      if (prim.getMode() !== Primitive.Mode.TRIANGLES) continue;
      const count = prim.getIndices()?.getCount() ?? prim.getAttribute('POSITION')?.getCount() ?? 0;
      n += Math.floor(count / 3);
    }
  return n;
}

/** 展平层级并把所有节点变换烘焙进顶点，让顶点坐标 = 原始 .glb 的世界坐标 */
async function bakeTransforms(doc: Document): Promise<void> {
  await doc.transform(dedup(), flatten());
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (mesh && mesh.listParents().filter((p) => p instanceof Node).length > 1) node.setMesh(mesh.clone());
  }
  for (const node of doc.getRoot().listNodes()) if (node.getMesh()) clearNodeTransform(node);
}

const applyMatrix = (doc: Document, m: Mat4) => {
  for (const mesh of doc.getRoot().listMeshes()) transformMesh(mesh, m as never);
};

function sceneBounds(doc: Document): Bounds {
  const scene = doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0];
  const b = getBounds(scene);
  return { min: [...b.min] as Vec3, max: [...b.max] as Vec3 };
}

type SimplifyFlag = NonNullable<Parameters<typeof MeshoptSimplifier.simplify>[5]>[number];
/** 带额外标志的减面器：Permissive 允许跨贴图接缝 / 硬边折叠（低多边形硬边模型否则几乎减不动） */
const withFlags = (extra: SimplifyFlag[]) => ({
  ...MeshoptSimplifier,
  ready: MeshoptSimplifier.ready,
  simplify: (...args: Parameters<typeof MeshoptSimplifier.simplify>) => {
    const [indices, positions, stride, target, error, flags = []] = args;
    return MeshoptSimplifier.simplify(indices, positions, stride, target, error, [...flags, ...extra]);
  },
});
const PERMISSIVE = withFlags(['Permissive']);

/**
 * 减面到目标三角面数。先保接缝减面；拓扑限制达不到目标时，改用 Permissive 再减一次。
 * 每轮按剩余比例重算，最多 4 轮。
 */
async function simplifyTo(doc: Document, target: number, error: number, permissiveFirst = false): Promise<void> {
  let permissive = permissiveFirst;
  for (let attempt = 0; attempt < 4; attempt++) {
    const tris = countTriangles(doc);
    if (tris <= target) return;
    const simplifier = permissive ? PERMISSIVE : MeshoptSimplifier;
    await doc.transform(simplify({ simplifier, ratio: capRatio(tris, target), error }), prune());
    const after = countTriangles(doc);
    if (after > target * 1.05 && after > tris * 0.95) {
      if (permissive) return; // 已经允许跨接缝仍减不动（误差上限），到此为止
      permissive = true;
    }
  }
}

function surfaceSampler(doc: Document): (x: number, z: number) => number | null {
  const prims: { pos: ArrayLike<number>; idx: ArrayLike<number> | null }[] = [];
  for (const mesh of doc.getRoot().listMeshes())
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION')?.getArray();
      if (!pos || prim.getMode() !== Primitive.Mode.TRIANGLES) continue;
      prims.push({ pos, idx: prim.getIndices()?.getArray() ?? null });
    }
  return (x, z) => {
    let best: number | null = null;
    for (const p of prims) {
      const y = topSurfaceY(p.pos, p.idx, x, z);
      if (y !== null && (best === null || y > best)) best = y;
    }
    return best;
  };
}

// —— 贴图 ——

type TextureMode = 'color' | 'linear' | 'normal';
const ktxCache = new Map<string, Promise<{ data: Uint8Array; mime: string }>>();
let ktx2Failure: string | null = null;
/** KTX2 编码失败的原因（已改用 WebP），没有失败为 null */
export const ktx2FailureReason = () => ktx2Failure;

function textureMode(texture: Texture): TextureMode {
  if (listTextureSlots(texture).some((s) => /normal/i.test(s))) return 'normal';
  return getTextureColorSpace(texture) === 'srgb' ? 'color' : 'linear';
}

/** Basis 编码器（WASM）会把进度直接打到标准输出，编码期间屏蔽 */
async function muteStdout<T>(fn: () => Promise<T>): Promise<T> {
  const write = process.stdout.write;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    return await fn();
  } finally {
    process.stdout.write = write;
  }
}

async function decodeResized(buffer: Uint8Array, scale: number) {
  const img = sharp(buffer);
  const meta = await img.metadata();
  const w = meta.width ?? 1, h = meta.height ?? 1;
  const limit = Math.max(64, Math.min(MAX_TEXTURE_SIZE, Math.round(Math.max(w, h) * scale)));
  const fit = Math.min(1, limit / Math.max(w, h));
  // KTX2 / Basis 要求宽高是 4 的倍数（mipmap 要求更严时由编码器处理），这里缩放后对齐到 4
  const tw = Math.max(4, Math.round((w * fit) / 4) * 4), th = Math.max(4, Math.round((h * fit) / 4) * 4);
  const resized = tw !== w || th !== h ? img.resize(tw, th, { fit: 'fill', kernel: 'lanczos3' }) : img;
  const { data, info } = await resized.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), width: info.width, height: info.height };
}

async function encodeTexture(image: Uint8Array, mode: TextureMode, scale: number, useKtx2: boolean): Promise<{ data: Uint8Array; mime: string }> {
  if (useKtx2 && !ktx2Failure) {
    try {
      const decoder = (buf: Uint8Array) => decodeResized(buf, scale);
      // 全部用 ETC1S（体积约为原 JPEG/PNG 的一半）；法线贴图开 normal map 调优、按线性空间编码。
      // 实测 512² 法线贴图 UASTC+zstd 约 78 KB、ETC1S 约 21 KB，网页端优先体积。
      const data = await muteStdout(() =>
        encodeToKTX2(image, {
          isUASTC: false, qualityLevel: 160, compressionLevel: 2, isNormalMap: mode === 'normal',
          isPerceptual: mode === 'color', isSetKTX2SRGBTransferFunc: mode === 'color', generateMipmap: true, isKTX2File: true,
          enableDebug: false, imageDecoder: decoder,
        }),
      );
      return { data, mime: 'image/ktx2' };
    } catch (e) {
      ktx2Failure = (e as Error).message || String(e);
      console.warn(`KTX2 编码失败，改用 WebP：${ktx2Failure}`);
    }
  }
  // 退路：缩放到 2048 以内并转 WebP（EXT_texture_webp）
  const { data, width, height } = await decodeResized(image, scale);
  const webp = await sharp(data, { raw: { width, height, channels: 4 } }).webp({ quality: mode === 'normal' ? 95 : 85 }).toBuffer();
  return { data: new Uint8Array(webp), mime: 'image/webp' };
}

async function compressTextures(doc: Document, scale: number, useKtx2: boolean): Promise<ModelResult['stats']['textureFormat']> {
  const textures = doc.getRoot().listTextures();
  if (!textures.length) return 'none';
  const formats = new Set<string>();
  for (const texture of textures) {
    const image = texture.getImage();
    const mime = texture.getMimeType();
    if (!image || !['image/png', 'image/jpeg', 'image/webp'].includes(mime)) {
      formats.add(mime === 'image/ktx2' ? 'ktx2' : 'original');
      continue;
    }
    const mode = textureMode(texture);
    const key = `${createHash('sha1').update(image).digest('hex')}|${mode}|${scale}|${useKtx2}`;
    let job = ktxCache.get(key);
    if (!job) ktxCache.set(key, (job = encodeTexture(image, mode, scale, useKtx2)));
    const out = await job;
    texture.setImage(out.data).setMimeType(out.mime);
    if (texture.getURI()) texture.setURI(texture.getURI().replace(/\.(png|jpe?g|webp)$/i, out.mime === 'image/ktx2' ? '.ktx2' : '.webp'));
    formats.add(out.mime === 'image/ktx2' ? 'ktx2' : 'webp');
  }
  if (formats.has('ktx2')) doc.createExtension(KHRTextureBasisu).setRequired(true);
  if (formats.has('webp')) doc.createExtension(EXTTextureWebP).setRequired(true);
  return formats.size === 1 ? ([...formats][0] as 'ktx2' | 'webp' | 'original') : 'mixed';
}

async function finish(doc: Document, textureScale: number, opts: PipelineOptions, io: NodeIO) {
  const format = await compressTextures(doc, textureScale, opts.ktx2);
  await doc.transform(prune());
  if (opts.meshopt) await doc.transform(meshopt({ encoder: MeshoptEncoder, level: 'medium' }));
  return { bytes: await io.writeBinary(doc), format };
}

export async function processModel(job: ModelJob, opts: PipelineOptions, built?: Document): Promise<ModelResult> {
  const io = await getIO();
  const doc = built ?? await io.read(job.src);
  doc.setLogger({ debug() {}, info() {}, warn() {}, error: console.error } as never);
  const trianglesSource = countTriangles(doc);

  await bakeTransforms(doc);
  const rotation = rotationMatrix(job.correction);
  const hasRotation = rotation.some((v, i) => v !== identity()[i]);
  if (hasRotation) applyMatrix(doc, rotation);
  // Procedural buildings keep the same world scale as their authored predecessors.
  const length = built && job.targetLength == null
    ? Math.max(...boundsSize(sceneBounds(await io.read(job.src)))) : job.targetLength;
  const { matrix: normalize, scale } = normalizeMatrix(sceneBounds(doc), length);
  applyMatrix(doc, normalize);
  const full = multiply(normalize, rotation); // 原始 .glb 坐标 → 导入后坐标（挂点同步换算）
  const bounds = sceneBounds(doc);

  await doc.transform(weld());
  await simplifyTo(doc, job.budget, 1);
  const trianglesBase = countTriangles(doc);

  const sampler = surfaceSampler(doc);
  const attach = resolveAttachPoints(job.attach, full, () => autoAttachPoints(bounds, job.weaponCount, job.engines, sampler));

  // 低模从减面后的模型复制，再各自压缩贴图（同一张图的编码结果有缓存，不重复编码）
  const lodDocs: Document[] = [];
  const trianglesLods: number[] = [];
  for (const level of LOD_LEVELS) {
    const lod = cloneDocument(doc);
    await simplifyTo(lod, lodTarget(trianglesBase, level.ratio, level.minTriangles), level.error, true);
    trianglesLods.push(countTriangles(lod));
    lodDocs.push(lod);
  }

  const base = await finish(doc, 1, opts, io);
  const lods: Uint8Array[] = [];
  for (let i = 0; i < lodDocs.length; i++) lods.push((await finish(lodDocs[i], LOD_LEVELS[i].textureScale, opts, io)).bytes);

  return {
    base: base.bytes,
    lods,
    attach: attach.points,
    stats: {
      trianglesSource,
      trianglesBase,
      trianglesLods,
      size: boundsSize(bounds).map((v) => Math.round(v * 100) / 100) as Vec3,
      scale: Math.round(scale * 1e5) / 1e5,
      textures: doc.getRoot().listTextures().length,
      textureFormat: base.format,
      attachSource: { weapons: attach.weapons, engines: built && attach.engines === 'yaml' ? 'geometry' : attach.engines },
    },
  };
}
