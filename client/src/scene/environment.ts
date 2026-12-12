import * as THREE from 'three/webgpu';
import { pass } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';

/**
 * 科幻金属反射环境贴图（IBL）：
 * 相比白色摄影棚，EVE 风格更需要深空暗底 + 高对比度线形灯条，
 * 这样金属装甲表面会拉出锐利的冷白/青蓝高光反射带，彻底告别黑塑料感。
 */
export function buildMetallicEnv(renderer: THREE.WebGPURenderer, mode: 'hangar' | 'space'): THREE.Texture | null {
  try {
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envScene = new THREE.Scene();
    envScene.background = new THREE.Color(mode === 'hangar' ? 0x060a10 : 0x03060c);

    const addStrip = (w: number, h: number, d: number, x: number, y: number, z: number, color: number, intensity: number) => {
      const col = new THREE.Color(color).multiplyScalar(intensity);
      const mat = new THREE.MeshBasicMaterial({ color: col });
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
      mesh.position.set(x, y, z);
      envScene.add(mesh);
    };

    if (mode === 'hangar') {
      // 顶部工业强光灯带（给船体顶部拉出冷白金属拉丝高光）
      addStrip(22, 0.4, 2.2, 0, 14, -5, 0xd8eeff, 3.8);
      addStrip(22, 0.4, 2.2, 0, 14, 5, 0xc8e4ff, 3.4);
      addStrip(16, 0.4, 1.4, 0, 15, 0, 0xffffff, 4.5);
      // 两侧冷青科幻反射灯带（给船体侧面拉出轮廓反光）
      addStrip(0.5, 4.5, 24, 16, 2.5, 0, 0x5cc8ff, 2.4);
      addStrip(0.5, 4.5, 24, -16, 2.5, 0, 0x5cc8ff, 1.9);
      // 低位暖琥珀工业反光（给船腹补一点暖金属层次）
      addStrip(18, 0.6, 3, 0, -9, 9, 0xffa44c, 1.5);
      addStrip(18, 0.6, 3, 0, -9, -9, 0x4580b5, 1.1);
      // 前后柔光板
      addStrip(14, 5, 0.5, 0, 4, 17, 0x9ac4e8, 1.7);
      addStrip(14, 5, 0.5, 0, 3, -17, 0x4b6a88, 1.2);
    } else {
      // 太空深空 IBL：强恒星反射点 + 冷蓝星云边缘反光
      addStrip(6, 6, 6, 18, 14, 14, 0xfff3dc, 5.2);
      addStrip(20, 4, 1, -14, 4, -18, 0x4da6ff, 1.8);
      addStrip(1, 5, 20, -18, -3, 6, 0x2c6fa8, 1.3);
      addStrip(16, 2, 16, 0, -16, 0, 0x162438, 0.9);
    }

    const rt = pmrem.fromScene(envScene, 0.035);
    pmrem.dispose();
    return rt.texture;
  } catch {
    return null;
  }
}

export interface BloomRenderer {
  render(enableBloom: boolean): void;
  dispose(): void;
}

/**
 * Three.js r171 的 PostProcessing 内部共用同一个模块级 _quadMesh。
 * 多个场景（机库 / 太空）切换时必须把目标 PostProcessing 的 needsUpdate 置为 true，
 * 强制重新绑定 _quadMesh.material.fragmentNode，否则画面会一直停留在前一个场景！
 */
let activePost: THREE.PostProcessing | null = null;

/**
 * WebGPU 后期 Bloom 辉光管线：高光灯带、引擎喷口与激光自动发散柔光；
 * 低画质或硬件不支持时自动无痛回退为直出渲染。
 */
export function createBloomRenderer(
  renderer: THREE.WebGPURenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  strength = 0.42,
  radius = 0.35,
  threshold = 0.88,
): BloomRenderer {
  let post: THREE.PostProcessing | null = null;
  let broken = false;

  const init = () => {
    if (post || broken) return;
    try {
      const p = new THREE.PostProcessing(renderer);
      const scenePass = pass(scene, camera);
      const sceneColor = scenePass.getTextureNode('output');
      const bloomPass = bloom(sceneColor, strength, radius, threshold);
      p.outputNode = sceneColor.add(bloomPass);
      post = p;
    } catch {
      broken = true;
    }
  };

  return {
    render(enableBloom: boolean) {
      if (enableBloom && !broken) {
        init();
        if (post) {
          try {
            if (activePost !== post) {
              post.needsUpdate = true;
              activePost = post;
            }
            post.render();
            return;
          } catch {
            if (activePost === post) activePost = null;
            broken = true;
            post = null;
          }
        }
      }
      activePost = null;
      renderer.render(scene, camera);
    },
    dispose() {
      if (activePost === post) activePost = null;
      post = null;
    },
  };
}

/** 增强舰船 PBR 材质的金属环境反射与引擎自发光强度，使其在 ACES + Bloom 下更有钢铁质感。 */
export function enhanceShipMaterials(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      if (m instanceof THREE.MeshStandardMaterial) {
        m.envMapIntensity = Math.max(m.envMapIntensity ?? 1, 1.45);
        // 稍微收紧高粗糙度哑光面，让船体金属接缝反射更清晰
        if (m.metalness < 0.25 && m.roughness > 0.7) {
          m.metalness = Math.max(m.metalness, 0.32);
          m.roughness = Math.min(m.roughness, 0.62);
        }
        if (m.emissive && (m.emissive.r + m.emissive.g + m.emissive.b > 0.08)) {
          m.emissiveIntensity = Math.max(m.emissiveIntensity ?? 1, 1.65);
        }
        m.needsUpdate = true;
      }
    }
  });
}
