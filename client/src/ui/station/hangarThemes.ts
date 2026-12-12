import * as THREE from 'three/webgpu';
import { deckNormals, dockDetails } from './dockDetails';
import type { FactionKey } from '@xj/shared/config/types';

/** 空间站机库建筑风格：四大势力 + 中立/商港 + 玩家自建星城（按建造归属固定，不随星系易主变化）。 */
export type HangarStyle = FactionKey | 'neutral' | 'player';

export interface HangarPalette {
  sky: number;
  fog: number;
  base: number;
  darkSteel: number;
  trim: number;
  accent: number;
  secondary: number;
  keyLight: number;
  rimLight: number;
  hazard: string;
}

export const HANGAR_LIGHTS: Record<HangarStyle, HangarPalette> = {
  // 玄穹重工堡垒：暗玄铁 + 锻铜装甲 + 熔炉暖橙/赤金工业灯
  xuanqiong: {
    sky: 0x09070a,
    fog: 0x120a0d,
    base: 0x261d20,
    darkSteel: 0x161215,
    trim: 0x5c433e,
    accent: 0xff6e3b,
    secondary: 0xffb35c,
    keyLight: 0xffead6,
    rimLight: 0xff7040,
    hazard: '#e06c38',
  },
  // 曜光高科穹顶：深海钛蓝 + 冷银白流线拱环 + 冰蓝相位光
  yaoguang: {
    sky: 0x050c17,
    fog: 0x081526,
    base: 0x1c2b3d,
    darkSteel: 0x101a28,
    trim: 0x4b6d8f,
    accent: 0x54d2ff,
    secondary: 0xb6eaff,
    keyLight: 0xe6f4ff,
    rimLight: 0x4bc5ff,
    hazard: '#54d2ff',
  },
  // 诺摩斯智械矩阵：冷灰瓷白 + 精密六角阵列 + 赛博冷青光束
  nomos: {
    sky: 0x060b0f,
    fog: 0x0a1419,
    base: 0x222c33,
    darkSteel: 0x13191e,
    trim: 0x6f8490,
    accent: 0x5ef2d6,
    secondary: 0xc2fff2,
    keyLight: 0xe9fcfa,
    rimLight: 0x4de6c8,
    hazard: '#5ef2d6',
  },
  // 奥瑟里亚生态星港：暗星紫黑 + 有机弧肋 + 生物星紫/琥珀光脉
  oseria: {
    sky: 0x090612,
    fog: 0x130b22,
    base: 0x271e36,
    darkSteel: 0x151020,
    trim: 0x604a7a,
    accent: 0xb57aff,
    secondary: 0xf0a654,
    keyLight: 0xf1e6ff,
    rimLight: 0xa66eff,
    hazard: '#b57aff',
  },
  // 中立 / 万象商港 / 自由港：冷工业钢灰 + 琥珀金商港跑道灯 + 货运桁架
  neutral: {
    sky: 0x070a0f,
    fog: 0x0d131c,
    base: 0x232a34,
    darkSteel: 0x141920,
    trim: 0x566474,
    accent: 0xf0a830,
    secondary: 0x64b8ff,
    keyLight: 0xf4f0e8,
    rimLight: 0xf0a830,
    hazard: '#f0a830',
  },
  // 玩家自建星城（Upwell 模块化高科风）：深钛灰 + 锐利冷青与纯白对接框架
  player: {
    sky: 0x050a11,
    fog: 0x0a1420,
    base: 0x1d2633,
    darkSteel: 0x0f151e,
    trim: 0x4d6278,
    accent: 0x4fd1ff,
    secondary: 0xf2f9ff,
    keyLight: 0xebf6ff,
    rimLight: 0x4fd1ff,
    hazard: '#4fd1ff',
  },
};

/**
 * 根据空间站的原始建造类型与是否玩家自建决定机库建筑风格：
 * 即使该星系被其他势力占领，空间站本身的建筑风格依然保持建造者的工业母题。
 */
export function resolveHangarStyle(
  ownerFaction: FactionKey | null | undefined,
  stationType?: string | null,
  isPlayer = false,
): HangarStyle {
  if (isPlayer) return 'player';
  if (stationType) {
    if (stationType === 'station_xuanqiong') return 'xuanqiong';
    if (stationType === 'station_yaoguang') return 'yaoguang';
    if (stationType === 'station_nomos') return 'nomos';
    if (stationType === 'station_oseria') return 'oseria';
    if (
      stationType.startsWith('station_wanxiang') ||
      stationType === 'station_independent' ||
      stationType === 'station_unflagged'
    ) {
      return 'neutral';
    }
  }
  return ownerFaction ?? 'neutral';
}

interface DeckTextures { map: THREE.CanvasTexture; rough: THREE.CanvasTexture; normal: THREE.DataTexture }
const deckTextureCache = new Map<HangarStyle, DeckTextures>();

/** 生成程序化金属甲板纹理（拼接装甲板 + 螺栓 + 警示边线 + 粗糙度差异），告别调试网格线。 */
function getDeckTextures(style: HangarStyle, palette: HangarPalette): DeckTextures | null {
  if (typeof document === 'undefined') return null;
  const cached = deckTextureCache.get(style);
  if (cached) return cached;

  const size = 512;
  const cColor = document.createElement('canvas');
  cColor.width = size;
  cColor.height = size;
  const ctx = cColor.getContext('2d');

  const cRough = document.createElement('canvas');
  cRough.width = size;
  cRough.height = size;
  const rctx = cRough.getContext('2d');
  if (!ctx || !rctx) return null;

  // 底色：深钛装甲板
  ctx.fillStyle = '#151b23';
  ctx.fillRect(0, 0, size, size);
  rctx.fillStyle = '#8a8a8a';
  rctx.fillRect(0, 0, size, size);

  // 交错工业金属板
  const cols = 4;
  const rows = 4;
  const pw = size / cols;
  const ph = size / rows;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const shade = ((x * 7 + y * 13) % 5) * 4;
      ctx.fillStyle = `rgb(${21 + shade}, ${27 + shade}, ${35 + shade})`;
      ctx.fillRect(x * pw + 2, y * ph + 2, pw - 4, ph - 4);

      const roughShade = 92 + ((x * 11 + y * 5) % 4) * 26;
      rctx.fillStyle = `rgb(${roughShade}, ${roughShade}, ${roughShade})`;
      rctx.fillRect(x * pw + 3, y * ph + 3, pw - 6, ph - 6);

      // 细微金属接缝高光与角部铆钉
      ctx.strokeStyle = 'rgba(130, 170, 210, 0.14)';
      ctx.lineWidth = 1;
      ctx.strokeRect(x * pw + 3, y * ph + 3, pw - 6, ph - 6);
      ctx.fillStyle = 'rgba(160, 195, 225, 0.22)';
      for (const bx of [8, pw - 10]) {
        for (const by of [8, ph - 10]) {
          ctx.fillRect(x * pw + bx, y * ph + by, 2, 2);
        }
      }
    }
  }

  // 停机坪工业导引线（极细暗淡的警示条纹）
  ctx.strokeStyle = palette.hazard;
  ctx.globalAlpha = 0.28;
  ctx.lineWidth = 3;
  ctx.strokeRect(6, 6, size - 12, size - 12);
  ctx.globalAlpha = 1;

  const map = new THREE.CanvasTexture(cColor);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(6, 6);
  map.colorSpace = THREE.SRGBColorSpace;

  const rough = new THREE.CanvasTexture(cRough);
  rough.wrapS = THREE.RepeatWrapping;
  rough.wrapT = THREE.RepeatWrapping;
  rough.repeat.set(6, 6);

  const pair = { map, rough, normal:deckNormals(size,pw) };
  deckTextureCache.set(style, pair);
  return pair;
}

/**
 * 构建工业级 3D 船坞机库壳体（统一单位坐标系，随后按座舰长度缩放）：
 * 包含金属拼接甲板、下沉停机泊位、发光对接环、远端巨型空间站气闸门，以及 6 套差异化建筑母题。
 */
export function buildHangarShell(style: HangarStyle): THREE.Group {
  const shell = new THREE.Group();
  const palette = HANGAR_LIGHTS[style];
  const deckTex = getDeckTextures(style, palette);

  const deckMat = new THREE.MeshStandardMaterial({
    color: deckTex ? 0xffffff : palette.darkSteel,
    map: deckTex?.map ?? null,
    roughnessMap: deckTex?.rough ?? null,
    normalMap: deckTex?.normal ?? null,
    normalScale: new THREE.Vector2(.53,.53),
    metalness: 0.78,
    roughness: 0.86,
    envMapIntensity: 1.35,
  });
  const hullDark = new THREE.MeshStandardMaterial({
    color: palette.darkSteel,
    metalness: 0.72,
    roughness: 0.52,
    envMapIntensity: 1.25,
  });
  const structMat = new THREE.MeshStandardMaterial({
    color: palette.base,
    metalness: 0.68,
    roughness: 0.46,
    envMapIntensity: 1.3,
  });
  const trimMat = new THREE.MeshStandardMaterial({
    color: palette.trim,
    metalness: 0.82,
    roughness: 0.34,
    envMapIntensity: 1.45,
  });
  // HDR 超亮发光灯带材质（触发 Bloom 辉光）
  const glowPrimary = new THREE.MeshBasicMaterial({
    color: new THREE.Color(palette.accent).multiplyScalar(1.27),
  });
  const glowSecondary = new THREE.MeshBasicMaterial({
    color: new THREE.Color(palette.secondary).multiplyScalar(1.18),
  });

  const place = (geo: THREE.BufferGeometry, material: THREE.Material, x: number, y: number, z: number) => {
    const mesh = new THREE.Mesh(geo, material);
    mesh.position.set(x, y, z);
    shell.add(mesh);
    return mesh;
  };
  const block = (w: number, h: number, d: number, x: number, y: number, z: number, material: THREE.Material = structMat) =>
    place(new THREE.BoxGeometry(w, h, d), material, x, y, z);

  // 1. 主甲板与下沉停机泊位底座
  block(13.5, 0.2, 15.5, 0, -0.78, 0, deckMat);
  // 停机泊位抬高外沿（左右导轨）
  for (const side of [-1, 1]) {
    block(0.55, 0.14, 11.4, side * 3.25, -0.62, 0, trimMat);
    block(0.06, 0.035, 10.6, side * 2.95, -0.54, 0, glowPrimary);
    // 外围维修走道台
    block(2.6, 0.24, 13.5, side * 5.2, -0.58, 0, hullDark);
    block(0.05, 0.03, 12.2, side * 3.92, -0.45, 0, glowSecondary);
  }

  // 2. 舰船正下方工业对接平台与发光光环
  const padOuter = place(new THREE.CylinderGeometry(1.48, 1.62, 0.08, 32), hullDark, 0, -0.66, 0);
  padOuter.rotation.y = Math.PI / 8;
  const padRing = place(new THREE.RingGeometry(1.18, 1.198, 128), glowPrimary, 0, -0.615, 0);
  padRing.rotation.x = -Math.PI / 2;
  const padInner = place(new THREE.RingGeometry(0.62, 0.629, 128), glowSecondary, 0, -0.614, 0);
  padInner.rotation.x = -Math.PI / 2;
  // 四个方向导引灯条
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2;
    const marker = block(0.08, 0.02, 0.55, Math.sin(a) * 1.9, -0.66, Math.cos(a) * 1.9, glowPrimary);
    marker.rotation.y = a;
  }

  // 3. 远端巨型空间站气闸门（EVE 标志性船坞大门剪影）
  const gateZ = -6.4;
  block(12.8, 5.8, 0.45, 0, 2.1, gateZ, hullDark);
  // 中央对开重型气闸门扇
  block(2.3, 3.6, 0.26, -1.22, 1.15, gateZ + 0.24, structMat);
  block(2.3, 3.6, 0.26, 1.22, 1.15, gateZ + 0.24, structMat);
  // 气闸门中缝发光力场线与门框
  block(0.06, 3.5, 0.08, 0, 1.15, gateZ + 0.39, glowPrimary);
  block(5.2, 0.22, 0.42, 0, 3.05, gateZ + 0.3, trimMat);
  block(4.8, 0.055, 0.08, 0, 2.92, gateZ + 0.5, glowSecondary);
  for (const side of [-1, 1]) {
    block(0.32, 3.8, 0.42, side * 2.55, 1.15, gateZ + 0.3, trimMat);
    block(0.06, 3.2, 0.08, side * 2.38, 1.15, gateZ + 0.52, glowPrimary);
  }

  // 4. 顶部高空工业天花桁架与顶灯条（给舰船顶部打高光反射）
  block(12.2, 0.3, 14.2, 0, 4.15, -0.4, hullDark);
  for (const z of [-4.2, -1.4, 1.4, 4.2]) {
    block(8.4, 0.16, 0.22, 0, 3.88, z, trimMat);
    block(5.2, 0.05, 0.12, 0, 3.76, z, glowSecondary);
  }

  // 5. 六套差异化建筑母题（四大势力使用不同几何体组合，保证视觉辨识度与单测覆盖）
  for (const side of [-1, 1]) {
    const x = side * 3.55;
    for (const z of [-4.2, -1.4, 1.4, 4.2]) {
      if (style === 'xuanqiong') {
        // 玄穹重工堡垒：倾斜厚重装甲斜撑 + 工业熔炉排气锥
        const buttress = block(0.56, 3.8, 0.62, x, 1.25, z, structMat);
        buttress.rotation.z = side * 0.12;
        block(1.35, 0.26, 0.34, side * 2.65, 2.75, z, trimMat);
        block(0.1, 1.6, 0.12, side * 3.18, 0.9, z, glowPrimary);
        const vent = place(new THREE.ConeGeometry(0.28, 0.55, 6), trimMat, side * 3.1, 3.35, z);
        vent.rotation.z = side * Math.PI * 0.5;
      } else if (style === 'yaoguang') {
        // 曜光高科穹顶：修长银蓝支柱 + 相位能量环
        block(0.22, 3.6, 0.42, x, 1.2, z, trimMat);
        block(0.05, 2.9, 0.08, side * 3.36, 1.15, z, glowPrimary);
      } else if (style === 'nomos') {
        // 诺摩斯智械矩阵：六角精密数据柱 + 悬浮正八面体节点
        place(new THREE.CylinderGeometry(0.18, 0.34, 3.8, 6), trimMat, x, 1.25, z);
        block(0.52, 0.045, 0.14, side * 3.22, 1.55, z, glowPrimary);
        const node = place(new THREE.OctahedronGeometry(0.22), glowSecondary, side * 2.85, 2.45, z);
        node.rotation.y = Math.PI / 4;
      } else if (style === 'oseria') {
        // 奥瑟里亚生态星港：有机弧形肋骨 + 生物共鸣囊
        const rib = place(new THREE.SphereGeometry(0.95, 14, 12), structMat, x, 1.3, z);
        rib.scale.set(0.36, 2.15, 0.65);
        rib.rotation.z = side * 0.26;
        const vein = place(new THREE.CapsuleGeometry(0.06, 1.25, 6, 10), glowPrimary, side * 3.05, 1.25, z);
        vein.rotation.z = side * 0.22;
      } else if (style === 'neutral') {
        // 万象商港 / 中立自由港：重型货运桁架柱 + 集装箱泊位 + 琥珀跑道灯
        block(0.38, 3.7, 0.38, x, 1.2, z, structMat);
        block(0.85, 0.55, 1.1, side * 4.55, -0.18, z, trimMat);
        block(0.14, 0.14, 0.45, side * 3.28, 0.35, z, glowPrimary);
        block(1.1, 0.16, 0.2, side * 2.8, 3.05, z, trimMat);
      } else {
        // 玩家自建星城：模块化高科悬臂桁架 + 锐利冷青对接框
        block(0.26, 3.75, 0.52, x, 1.25, z, trimMat);
        block(0.06, 3.2, 0.06, side * 3.32, 1.25, z, glowPrimary);
        const arm = block(1.25, 0.14, 0.18, side * 2.75, 2.55, z, structMat);
        arm.rotation.z = -side * 0.18;
      }
    }
  }

  // 横跨船坞的标志性拱桥 / 龙门架
  for (const z of [-4.2, -1.4, 1.4, 4.2]) {
    if (style === 'yaoguang') {
      const arch = place(new THREE.TorusGeometry(3.62, 0.11, 10, 42, Math.PI), trimMat, 0, -0.45, z);
      arch.scale.y = 0.92;
      const halo = place(new THREE.TorusGeometry(3.48, 0.025, 8, 42, Math.PI), glowPrimary, 0, -0.45, z);
      halo.scale.y = 0.92;
    } else if (style === 'oseria') {
      const arch = place(new THREE.TorusGeometry(3.75, 0.2, 10, 36, Math.PI), structMat, 0, -0.45, z);
      arch.scale.y = 0.98;
    } else if (style === 'xuanqiong') {
      block(7.2, 0.28, 0.38, 0, 3.25, z, trimMat);
      block(3.8, 0.05, 0.09, 0, 3.08, z, glowPrimary);
    } else if (style === 'nomos') {
      block(7.0, 0.16, 0.22, 0, 3.15, z, trimMat);
      block(6.2, 0.04, 0.06, 0, 3.03, z, glowPrimary);
    } else if (style === 'player') {
      block(7.1, 0.18, 0.28, 0, 3.28, z, trimMat);
      block(5.4, 0.045, 0.06, 0, 3.16, z, glowPrimary);
    } else {
      block(7.3, 0.24, 0.32, 0, 3.2, z, structMat);
      block(2.6, 0.06, 0.08, 0, 3.05, z, glowPrimary);
    }
  }

  dockDetails(shell,palette,deckMat,trimMat);
  return shell;
}
