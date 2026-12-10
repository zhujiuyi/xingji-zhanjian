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
const imageLoader = new THREE.ImageLoader();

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
    const r = await fetch('/assets/manifest.json');
    if(!r.ok)throw new Error(String(r.status));
    return await r.json() as Manifest;
  });
  if(loaded)manifest=loaded;
  return manifest;
}

export const iconUrl = (key: string): string | null => (manifest.icons[key] ? url(manifest.icons[key]) : null);

/** 加载模型（同名只加载一次）。缺失时返回 null，调用方用占位几何体。 */
export function loadModel(name: string): Promise<GLTF | null> {
  let p = gltfCache.get(name);
  if (!p) {
    const rel = manifest.models[name];
    p = rel ? loadAsset(()=>loader.loadAsync(url(rel))) : Promise.resolve(null);
    gltfCache.set(name, p);
  }
  return p;
}

export function loadTexture(name: string, equirect = false): THREE.Texture | null {
  const rel = manifest.textures[name];
  if (!rel) return null;
  let t = texCache.get(name);
  if (!t) {
    t = new THREE.Texture();
    const texture=t;
    void loadAsset(()=>imageLoader.loadAsync(url(rel))).then(image=>{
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
