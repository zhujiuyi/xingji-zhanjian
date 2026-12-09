import * as THREE from 'three/webgpu';
import type { ResourceCatalog } from '@xj/shared/resource/config';
import { loadTexture } from './assets';

interface CloudPart {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  local: THREE.Matrix4;
}

/** 用三张交叉的透明贴图从各个视角表现气云，不为每一片云单独加载模型。 */
export function gasCloudParts(catalog: ResourceCatalog, typeKey: string): CloudPart[] | null {
  const gas = catalog.gas.types[typeKey];
  if (!gas) return null;
  const material = new THREE.MeshBasicMaterial({
    map: loadTexture(gas.texture) ?? undefined,
    color: 0xffffff,
    transparent: true,
    opacity: 0.72,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const geometry = new THREE.PlaneGeometry(2, 2);
  return [
    { geometry, material, local: new THREE.Matrix4() },
    { geometry, material, local: new THREE.Matrix4().makeRotationX(Math.PI / 2) },
    { geometry, material, local: new THREE.Matrix4().makeRotationY(Math.PI / 2) },
  ];
}
