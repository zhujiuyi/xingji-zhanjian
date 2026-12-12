import * as THREE from 'three/webgpu';

/** 从中心到边缘的光强，存在线性颜色通道内。边缘趋于零，叠加混合不会出现矩形边界。 */
export function radialLight(profile: (r: number) => number, size = 128) {
  const bytes = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const r = Math.hypot((2 * (x + 0.5)) / size - 1, (2 * (y + 0.5)) / size - 1);
      const n = 4 * (y * size + x);
      bytes[n] = bytes[n + 1] = bytes[n + 2] = Math.round(255 * (r >= 1 ? 0 : THREE.MathUtils.clamp(profile(r), 0, 1)));
      bytes[n + 3] = 255;
    }
  const map = new THREE.DataTexture(bytes, size, size);
  map.magFilter = THREE.LinearFilter;
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.generateMipmaps = true;
  map.needsUpdate = true;
  return map;
}

/** 仅压缩近景天体的视角。保留方向与远景比例，最近时也能看到弯曲的地平线。 */
export function skyRadius(radius: number, distance: number, star: boolean) {
  const limit = star ? 0.13 : 0.24;
  const ratio = radius / Math.max(radius, distance);
  return ratio / (1 + (ratio / limit) ** 4) ** 0.25;
}
