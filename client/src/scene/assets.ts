import * as THREE from 'three/webgpu';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';

/** 素材清单（tools/importAssets 生成）。 */
export interface Manifest {
  models: Record<string, string>;
  textures: Record<string, string>;
  icons: Record<string, string>;
  missing: string[];
}

let manifest: Manifest = { models: {}, textures: {}, icons: {}, missing: [] };
const gltfCache = new Map<string, Promise<GLTF | null>>();
const texCache = new Map<string, THREE.Texture>();
const loader = new GLTFLoader();
const texLoader = new THREE.TextureLoader();

const url = (rel: string) => `/assets/${rel.split('/').map(encodeURIComponent).join('/')}`;

export async function loadManifest(): Promise<Manifest> {
  try {
    const r = await fetch('/assets/manifest.json');
    if (r.ok) manifest = (await r.json()) as Manifest;
  } catch {
    // 没导入素材时全部用占位几何体
  }
  return manifest;
}

export const iconUrl = (key: string): string | null => (manifest.icons[key] ? url(manifest.icons[key]) : null);

/** 加载模型（同名只加载一次）。缺失时返回 null，调用方用占位几何体。 */
export function loadModel(name: string): Promise<GLTF | null> {
  let p = gltfCache.get(name);
  if (!p) {
    const rel = manifest.models[name];
    p = rel ? loader.loadAsync(url(rel)).catch(() => null) : Promise.resolve(null);
    gltfCache.set(name, p);
  }
  return p;
}

export function loadTexture(name: string, equirect = false): THREE.Texture | null {
  const rel = manifest.textures[name];
  if (!rel) return null;
  let t = texCache.get(name);
  if (!t) {
    t = texLoader.load(url(rel));
    t.colorSpace = THREE.SRGBColorSpace;
    if (equirect) t.mapping = THREE.EquirectangularReflectionMapping;
    texCache.set(name, t);
  }
  return t;
}

/**
 * 把模型实例缩放到指定长度（最长边），原点移到包围盒中心（《技术方案》3.10：尺寸由导入统一处理）。
 */
export function instantiate(gltf: GLTF, length: number): THREE.Object3D {
  const inner = gltf.scene.clone(true);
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
