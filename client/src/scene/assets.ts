import * as THREE from 'three/webgpu';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { fetchCached, manifestVersion, pruneCache } from './assetCache';
import { enhanceShipMaterials } from './environment';
import type { AssetManifest, Livery } from '@xj/shared/assetManifest';

/** 素材清单（tools/importAssets 生成）。 */
export interface Manifest {
  models: Record<string, string>;
  textures: Record<string, string>;
  icons: Record<string, string>;
  missing: string[];
  /** 低模（可选）：lods[模型名][0] = 一级低模，[1] = 二级低模；没有条目时只有原模型 + 图标两级 */
  lods?: Record<string, string[]>;
  liveries?: Record<string, Livery>;
  attachPoints?: AssetManifest['attachPoints'];
  /** 清单版本（可选）；没有时用清单原文的哈希 */
  version?: string;
}

let manifest: Manifest = { models: {}, textures: {}, icons: {}, missing: [] };
/** 当前清单的内容版本，IndexedDB 缓存键的一部分（见 assetCache）。 */
let contentVersion = '';
const gltfCache = new Map<string, Promise<GLTF | null>>();
const frames = new Map<string, Promise<GLTF | null>>();
export function enginePorts(visual:string) {
  return manifest.attachPoints?.[visual]?.engines;
}
export function weaponPorts(visual: string) {
  return manifest.attachPoints?.[visual]?.weapons;
}
export function engineColor(visual:string) {
  return manifest.liveries?.[visual]?.flux ?? 0x53c9ff;
}
const texCache = new Map<string, THREE.Texture>();
const texReadyCache = new Map<string, Promise<THREE.Texture | null>>();
const loader = new GLTFLoader();
loader.setMeshoptDecoder(MeshoptDecoder);
const ktx2 = new KTX2Loader().setTranscoderPath('/basis/');
const imageLoader = new THREE.ImageLoader();

/** KTX2 转码需要知道显卡支持哪些压缩格式：渲染器初始化后调用一次。 */
let markLoadersReady: () => void = () => {};
const loadersReady = new Promise<void>((resolve) => {
  markLoadersReady = resolve;
});
let loadersConfigured = false;
export function setupLoaders(renderer: THREE.WebGPURenderer): void {
  if (loadersConfigured) return;
  loadersConfigured = true;
  try {
    ktx2.detectSupport(renderer as unknown as Parameters<KTX2Loader['detectSupport']>[0]);
    loader.setKTX2Loader(ktx2);
  } catch {
    // 检测失败时不注册 KTX2（未压缩贴图照常可读）
  }
  markLoadersReady();
}

const url = (rel: string) => `/assets/${rel.split('/').map(encodeURIComponent).join('/')}`;

async function loadAsset<T>(load:()=>Promise<T>):Promise<T|null>{
  for(let attempt=0;attempt<=3;attempt++){
    try{return await load();}
    catch{if(attempt<3)await new Promise(resolve=>setTimeout(resolve,150*2**attempt));}
  }
  return null;
}

export async function loadManifest(): Promise<Manifest> {
  const loaded=await loadAsset(async()=>{
    // 清单本身每次都走网络（很小），它的内容决定缓存版本
    const r = await fetch('/assets/manifest.json', { cache: 'no-cache' });
    if(!r.ok)throw new Error(String(r.status));
    const text = await r.text();
    const m = JSON.parse(text) as Manifest;
    return { m, version: manifestVersion(text, m.version) };
  });
  if(loaded){
    manifest=loaded.m;
    contentVersion=loaded.version;
    void pruneCache(contentVersion);
  }
  return manifest;
}

export const iconUrl = (key: string): string | null => (manifest.icons[key] ? url(manifest.icons[key]) : null);

/** 读一个 glb：先查 IndexedDB 缓存，再下载；解析时支持 Meshopt 压缩网格和 KTX2 贴图。 */
async function loadGltf(rel: string): Promise<GLTF> {
  const full = url(rel);
  const { data } = await fetchCached(full, contentVersion);
  // 等渲染器就绪（KTX2 需要），最多等 3 秒；未压缩模型不受影响
  await Promise.race([loadersReady, new Promise((r) => setTimeout(r, 3000))]);
  return loader.parseAsync(data, full.slice(0, full.lastIndexOf('/') + 1));
}

/** 加载模型（同名只加载一次）。缺失时返回 null，调用方用占位几何体。 */
export function loadModel(name: string): Promise<GLTF | null> {
  return loadModelLevel(name, 0);
}

/** Share buffers, hull plating and normals. Only the colour slots belong to each skin. */
function paintModel(frame: GLTF, paint: Livery): GLTF {
  const scene = frame.scene.clone(true);
  const paintSlot = (m: THREE.Material) => {
    if (!(m instanceof THREE.MeshStandardMaterial) || !Object.hasOwn(paint, m.name)) return m;
    const colored = m.clone();
    const color = paint[m.name as keyof Livery];
    colored.color.setHex(color);
    if (m.name === 'flux' || m.name === 'lamp') colored.emissive.setHex(color);
    return colored;
  };
  scene.traverse(o => {
    if (!(o as THREE.Mesh).isMesh) return;
    const mesh = o as THREE.Mesh;
    mesh.material = Array.isArray(mesh.material) ? mesh.material.map(paintSlot) : paintSlot(mesh.material);
  });
  return { ...frame, scene, scenes: [scene] };
}

/** 模型共有几级网格：原模型 + 清单里登记的低模数量（模型缺失时为 0）。 */
export function modelLevels(name: string): number {
  if (!manifest.models[name]) return 0;
  return 1 + (manifest.lods?.[name]?.length ?? 0);
}

/** 加载第 level 级网格（0 = 原模型，1 = 一级低模，2 = 二级低模）。不存在时返回 null。 */
export function loadModelLevel(name: string, level: number): Promise<GLTF | null> {
  const key = level ? `${name}#${level}` : name;
  let p = gltfCache.get(key);
  if (!p) {
    const rel = level ? manifest.lods?.[name]?.[level - 1] : manifest.models[name];
    if (!rel) p = Promise.resolve(null);
    else {
      let base = frames.get(rel);
      if (!base) frames.set(rel, base = loadAsset(() => loadGltf(rel)));
      const paint = manifest.liveries?.[name];
      p = paint ? base.then(frame => frame && paintModel(frame, paint)) : base;
    }
    gltfCache.set(key, p);
  }
  return p;
}

/** 贴图：缓存里的原始字节转成图片元素（保持与直接加载图片完全相同的翻转、色彩处理）。 */
async function loadImage(rel: string): Promise<HTMLImageElement> {
  const { data, type } = await fetchCached(url(rel), contentVersion);
  const blobUrl = URL.createObjectURL(new Blob([data], type ? { type } : undefined));
  try {
    return await imageLoader.loadAsync(blobUrl);
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}

export function loadTexture(name: string, equirect = false): THREE.Texture | null {
  const rel = manifest.textures[name];
  if (!rel) return null;
  let t = texCache.get(name);
  if (!t) {
    t = new THREE.Texture();
    const texture=t;
    void loadAsset(()=>loadImage(rel)).then(image=>{
      if(image)texture.image=image;
      else{
        const fallback=document.createElement('canvas');fallback.width=fallback.height=2;
        const ctx=fallback.getContext('2d');
        if(ctx){ctx.fillStyle='#333d48';ctx.fillRect(0,0,2,2);}
        texture.image=fallback;
      }
      texture.needsUpdate=true;
    });
    t.colorSpace = THREE.SRGBColorSpace;
    if (equirect) {
      t.mapping = THREE.EquirectangularReflectionMapping;
      t.generateMipmaps = true;
      t.minFilter = THREE.LinearMipmapLinearFilter;
    }
    texCache.set(name, t);
  }
  return t;
}

/**
 * WebGPU 安全的异步贴图加载：等图片解码完毕后再构造 THREE.Texture(image)，
 * 避免 WebGPURenderer 首次绑定时把未就绪贴图锁死为 1×1 纯色显存纹理（行星变纯灰墙的元凶）。
 */
export function loadTextureReady(name: string, equirect = false): Promise<THREE.Texture | null> {
  const rel = manifest.textures[name];
  if (!rel) return Promise.resolve(null);
  const key = `${equirect ? 'eq:' : ''}${name}`;
  let p = texReadyCache.get(key);
  if (!p) {
    p = loadAsset(() => loadImage(rel)).then((image) => {
      if (!image) return null;
      const t = new THREE.Texture(image);
      t.colorSpace = THREE.SRGBColorSpace;
      if (equirect) {
        t.mapping = THREE.EquirectangularReflectionMapping;
        t.generateMipmaps = true;
        t.minFilter = THREE.LinearMipmapLinearFilter;
      } else {
        t.wrapS = THREE.RepeatWrapping;
        t.wrapT = THREE.ClampToEdgeWrapping;
        t.anisotropy = 4;
      }
      t.needsUpdate = true;
      return t;
    });
    texReadyCache.set(key, p);
  }
  return p;
}

/**
 * 把模型实例缩放到指定长度（最长边），原点移到包围盒中心（《技术方案》3.10：尺寸由导入统一处理）。
 */
export function instantiate(gltf: GLTF, length: number): THREE.Object3D {
  const inner = gltf.scene.clone(true);
  enhanceShipMaterials(inner);
  const box = new THREE.Box3().setFromObject(inner);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const longest = Math.max(size.x, size.y, size.z) || 1;
  inner.position.sub(center);
  const holder = new THREE.Group();
  holder.add(inner);
  holder.scale.setScalar(length / longest);
  return holder;
}
