import * as THREE from 'three/webgpu';
import type { FactionKey } from '@xj/shared/config/types';

export const HANGAR_LIGHTS: Record<FactionKey, { sky: number; base: number; trim: number; accent: number }> = {
  xuanqiong: { sky: 0x170e11, base: 0x553537, trim: 0x956161, accent: 0xff8069 },
  yaoguang: { sky: 0x0b192b, base: 0x344a64, trim: 0x668eaf, accent: 0x8cdaff },
  nomos: { sky: 0x12191e, base: 0x34404a, trim: 0xa5b8c1, accent: 0xc7f4f1 },
  oseria: { sky: 0x180f26, base: 0x493452, trim: 0x825991, accent: 0xbb91ff },
};

/** 机库结构使用同一组单位坐标，空间随座舰长度缩放。 */
export function buildHangarShell(faction: FactionKey): THREE.Group {
  const shell = new THREE.Group();
  const palette = HANGAR_LIGHTS[faction];
  const dark = new THREE.MeshStandardMaterial({ color: palette.base, metalness: 0.42, roughness: 0.68 });
  const trim = new THREE.MeshStandardMaterial({ color: palette.trim, metalness: 0.5, roughness: 0.48 });
  const strip = new THREE.MeshBasicMaterial({ color: palette.accent });
  const place = (geo: THREE.BufferGeometry, material: THREE.Material, x: number, y: number, z: number) => {
    const mesh = new THREE.Mesh(geo, material);
    mesh.position.set(x, y, z);
    shell.add(mesh);
    return mesh;
  };
  const block = (w: number, h: number, d: number, x: number, y: number, z: number, material: THREE.Material = dark) =>
    place(new THREE.BoxGeometry(w, h, d), material, x, y, z);
  block(7.6, 0.13, 8.4, 0, -0.65, 0);
  const floor = new THREE.GridHelper(7.2, 24, palette.trim, palette.base);
  floor.position.y = -0.577;
  shell.add(floor);

  for (const side of [-1, 1]) {
    const edge = side * 2.8;
    block(0.25, 0.14, 7.2, edge, -0.53, 0, trim);
    block(0.045, 0.025, 6.8, edge, -0.45, 0, strip);
    for (const z of [-2.7, 0, 2.7]) {
      if (faction === 'xuanqiong') {
        block(0.44, 2.15, 0.45, edge, 0.47, z);
        block(1.2, 0.22, 0.24, side * 2.2, 1.4, z, trim);
      } else if (faction === 'nomos') {
        place(new THREE.CylinderGeometry(0.13, 0.29, 2.4, 6), trim, edge, 0.62, z);
        block(0.46, 0.04, 0.11, edge, 1.1, z, strip);
      } else if (faction === 'oseria') {
        const rib = place(new THREE.SphereGeometry(0.75, 12, 10), dark, edge, 0.72, z);
        rib.scale.set(0.46, 1.8, 0.82);
        rib.rotation.z = side * 0.35;
      } else {
        block(0.14, 1.8, 0.32, edge, 0.35, z, trim);
      }
    }
  }
  for (const z of [-2.7, 2.7]) {
    if (faction === 'yaoguang' || faction === 'oseria') {
      const rim = place(new THREE.TorusGeometry(2.82, faction === 'yaoguang' ? 0.09 : 0.22, 8, 36, Math.PI), trim, 0, -0.45, z);
      rim.scale.y = faction === 'yaoguang' ? 0.82 : 0.97;
    } else {
      block(5.45, 0.18, 0.26, 0, 1.58, z, trim);
      if (faction === 'nomos') block(4.8, 0.035, 0.065, 0, 1.46, z, strip);
    }
  }
  return shell;
}
