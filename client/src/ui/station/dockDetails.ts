import * as THREE from 'three/webgpu';
import type { HangarPalette } from './hangarThemes';

/** Wrap tile boundaries so a seam is lit identically on adjacent deck panels. */
export function deckNormals(size: number, cell: number) {
  const height = new Float32Array(size * size),
    data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const a = x % cell,
        b = y % cell,
        d = Math.min(a, b, cell - 1 - a, cell - 1 - b);
      const bolt = Math.hypot(Math.min(a, cell - a) - 9, Math.min(b, cell - b) - 9);
      height[y * size + x] = (d < 2 ? 0 : d < 4 ? 0.28 : 0.64) + (bolt < 2 ? 0.26 : 0) + 0.021 * Math.sin(y * 13 + x * 0.14);
    }
  const sample = (x: number, y: number) => height[((y + size) % size) * size + ((x + size) % size)];
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const u = sample(x - 1, y) - sample(x + 1, y),
        v = sample(x, y + 1) - sample(x, y - 1),
        scale = 127 / Math.hypot(u, v, 1);
      data.set([128 + u * scale, 128 + v * scale, 128 + scale, 255], 4 * (y * size + x));
    }
  const tex = new THREE.DataTexture(data, size, size);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.repeat.set(6, 6);
  tex.flipY = true;
  tex.needsUpdate = true;
  return tex;
}

/** Catwalks, recessed crew galleries and pad registration lights. The small details
 * are grouped by material and instanced across the whole dock. */
export function dockDetails(root: THREE.Group, p: HangarPalette, deck: THREE.Material, trim: THREE.Material) {
  const cold = new THREE.MeshBasicMaterial({ color: 0x6990a8 });
  const warm = new THREE.MeshBasicMaterial({ color: 0xcd9249 });
  const accent = new THREE.MeshBasicMaterial({ color: new THREE.Color(p.accent).multiplyScalar(0.92) });
  const recess = new THREE.MeshStandardMaterial({ color: 0x07121e, metalness: 0.55, roughness: 0.58 });
  const blocks = new Map<THREE.Material, THREE.Matrix4[]>();
  const temp = new THREE.Object3D();
  function bar(mat: THREE.Material, x: number, y: number, z: number, w: number, h: number, d: number, rz = 0, ry = 0) {
    const list = blocks.get(mat) ?? [];
    temp.position.set(x, y, z);
    temp.rotation.set(0, ry, rz, 'YXZ');
    temp.scale.set(w, h, d);
    temp.updateMatrix();
    list.push(temp.matrix.clone());
    blocks.set(mat, list);
  }
  for (let i = 0; i < 4; i++) {
    const side = i % 2 ? 1 : -1;
    const along = i < 2;
    function wall(mat: THREE.Material, x: number, y: number, z: number, w: number, h: number, d: number, rz = 0) {
      if (along) bar(mat, side * z, y, x, w, h, d, rz, Math.PI / 2);
      else bar(mat, x, y, side * z, w, h, d, rz);
    }
    const depth = along ? 5.36 : 6.12;
    // Stacked service decks, small aperture lights and deep braces give the hull a scale reference.
    wall(recess, 0, 1.55, depth + 0.15, 13.6, 5.3, 0.28);
    for (let row = 0; row < 6; row++) {
      const y = -0.43 + row * 0.58;
      wall(trim, 0, y, depth - 0.18, 13.5, 0.064, 0.51);
      wall(deck, 0, y + 0.24, depth, 13.5, 0.34, 0.11);
      wall(cold, 0, y + 0.06, depth - 0.31, 12.7, 0.009, 0.018);
      for (let j = 0; j < 12; j++) {
        const x = (j - 5.5) * 1.08;
        wall(trim, x, y + 0.26, depth - 0.21, 0.085, 0.41, 0.26);
        wall(recess, x + 0.51, y + 0.26, depth - 0.088, 0.8, 0.19, 0.018);
        if ((j + row) % 3 !== 0) wall(accent, x + 0.29, y - 0.06, depth - 0.36, 0.23, 0.01, 0.04);
        for (let c = 0; c < 8; c++) {
          const k = j * 67 + row * 17 + c * 37 + i * 13;
          if (k % 7 < 3) continue;
          wall(k % 5 ? cold : warm, x + 0.18 + c * 0.094, y + 0.25, depth - 0.111, 0.05, 0.019, 0.03);
          if (k % 4) wall(k % 4 === 1 ? cold : warm, x + 0.18 + c * 0.094, y + 0.305, depth - 0.111, 0.05, 0.016, 0.03);
        }
      }
    }
    for (let j = -3; j <= 3; j++) {
      const x = j * 1.8;
      wall(trim, x, 1.37, depth - 0.48, 0.18, 4.1, 0.31);
      wall(recess, x, 1.08, depth - 0.66, 0.115, 3.45, 0.12);
      wall(accent, x, 0.68, depth - 0.74, 0.021, 1.28, 0.035);
      wall(trim, x + 0.44, 0.29, depth - 0.51, 0.046, 1.63, 0.16, -0.55);
      wall(trim, x + 0.44, 1.68, depth - 0.51, 0.046, 1.63, 0.16, 0.55);
    }
  }
  for (let i = 0; i < 144; i++) {
    const a = (i * Math.PI) / 72,
      major = i % 12 === 0;
    const marker = (mat: THREE.Material, r: number, y: number, w: number, h: number, d: number) => {
      bar(mat, Math.sin(a) * r, y, Math.cos(a) * r, w, h, d, 0, a);
    };
    marker(major ? warm : trim, 0.822, -0.61, major ? 0.02 : 0.009, 0.008, major ? 0.14 : 0.052);
    if (i % 3) marker(i % 9 === 1 ? cold : accent, 1.016, -0.611, 0.033, 0.005, 0.006);
    if (i % 12 === 0) {
      marker(trim, 1.36, -0.602, 0.24, 0.035, 0.12);
      marker(recess, 1.36, -0.582, 0.19, 0.012, 0.081);
      marker(cold, 1.36, -0.575, 0.13, 0.007, 0.012);
    }
    if (i % 36 < 8) marker(i % 2 ? recess : warm, 1.56, -0.652, 0.046, 0.012, 0.108);
  }
  const block = new THREE.BoxGeometry(1, 1, 1);
  for (const [mat, list] of blocks) {
    const batch = new THREE.InstancedMesh(block, mat, list.length);
    list.forEach((m, i) => batch.setMatrixAt(i, m));
    root.add(batch);
  }
}

/** A feathered occlusion footprint on the pad, in hull-length units. */
export function contactShadow() {
  const rgba = new Uint8Array(128 * 128 * 4);
  for (let y = 0; y < 128; y++)
    for (let x = 0; x < 128; x++) {
      const t = Math.hypot(x - 63.5, y - 63.5) / 64;
      rgba[(128 * y + x) * 4 + 3] = Math.round(222 * Math.max(0, 1 - t * t) ** 2.5);
    }
  const tex = new THREE.DataTexture(rgba, 128, 128);
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(0.96, 1.75),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }),
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = -0.607;
  return shadow;
}
