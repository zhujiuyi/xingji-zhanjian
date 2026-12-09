import * as THREE from 'three/webgpu';
import type { EntitySnapshot } from '@xj/shared/protocol/messages';

/**
 * 玩家建筑的占位几何体（M5 任务 17）：模型 `素材/场景物体/<model>_<势力中文名>.glb`（快照 visual）缺失时使用。
 * 空间站：圆柱主体 + 环；炮台：底座 + 炮管；采矿设施、监听站：方块 + 天线。按快照 radius 缩放（最长边 ≈ 直径）。
 * 部署中、拆除中的建筑半透明。
 */
export function structurePlaceholder(s: Pick<EntitySnapshot, 'radius' | 'typeKey' | 'structure'>): THREE.Object3D {
  const g = new THREE.Group();
  const key = s.structure?.typeKey ?? s.typeKey;
  const building = s.structure?.state === 'deploying' || s.structure?.state === 'unanchoring';
  const mat = new THREE.MeshStandardMaterial({
    color: 0x8f9bb0,
    metalness: 0.5,
    roughness: 0.5,
    transparent: building,
    opacity: building ? 0.45 : 1,
  });
  const r = Math.max(1, s.radius);
  if (key.startsWith('station')) {
    const body = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.35, r * 0.35, r * 1.6, 16), mat);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(r * 0.8, r * 0.08, 8, 32).rotateX(Math.PI / 2), mat);
    g.add(body, ring);
  } else if (key.endsWith('Turret')) {
    const base = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.6, r * 0.8, r * 0.6, 12), mat);
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.1, r * 0.1, r * 1.4, 8).rotateZ(Math.PI / 2), mat);
    barrel.position.set(r * 0.5, r * 0.45, 0);
    g.add(base, barrel);
  } else {
    const box = new THREE.Mesh(new THREE.BoxGeometry(r * 1.2, r * 0.8, r * 1.2), mat);
    const mast = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.05, r * 0.05, r * 1.6, 6), mat);
    mast.position.y = r * 0.8;
    g.add(box, mast);
  }
  return g;
}
