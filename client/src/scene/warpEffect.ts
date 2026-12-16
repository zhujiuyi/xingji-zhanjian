import * as THREE from 'three/webgpu';
import type { WarpFlight } from '../game/warpFlight';
import { LightRibbons } from './lightRibbons';

const TAU = Math.PI * 2;
const AXIS = new THREE.Vector3(0, 0, 1);
const STREAMS = 440;

function randomSequence(seed: number) {
  return () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
}

/** 周期噪声沿航向拉长。两轴均无接缝，靠近和远离时由 mipmap 过滤细丝。 */
function plasmaTexture() {
  const random = randomSequence(381);
  const w = 512,
    h = 128;
  const values = new Float32Array(w * h);
  for (let i = 0; i < values.length; i++) values[i] = random();
  const sample = (x: number, y: number) => values[(y & (h - 1)) * w + (x & (w - 1))];
  const noise = (x: number, y: number, nx: number, ny: number) => {
    const px = x * nx,
      py = y * ny;
    const i = Math.floor(px),
      j = Math.floor(py);
    const u = THREE.MathUtils.smoothstep(px - i, 0, 1),
      v = THREE.MathUtils.smoothstep(py - j, 0, 1);
    const l = i & (nx - 1),
      r = (i + 1) & (nx - 1),
      a = j & (ny - 1),
      b = (j + 1) & (ny - 1);
    return (sample(l, a) * (1 - u) + sample(r, a) * u) * (1 - v) + (sample(l, b) * (1 - u) + sample(r, b) * u) * v;
  };
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = x / w,
        v = y / h;
      const curl = u + 0.038 * noise(u, v, 8, 4) + 0.007 * noise(u, v, 32, 8);
      const gas = 0.52 * noise(curl, v, 16, 4) + 0.29 * noise(curl, v, 64, 8) + 0.19 * noise(curl, v, 256, 16);
      const filament = noise(curl, v, 256, 8) ** 6;
      const energy = Math.min(1, gas ** 3 * (0.78 + 1.6 * filament));
      const ice = noise(u, v, 8, 2);
      const offset = (y * w + x) * 4;
      rgba[offset] = energy * (26 + 62 * (1 - ice));
      rgba[offset + 1] = energy * (45 + ice * 155);
      rgba[offset + 2] = energy * 255;
      rgba[offset + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(rgba, w, h);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

/** 开放的螺旋光幕。远端逐渐消光，近端绕过镜头，轴心和舰体之间没有封口或发光实体。 */
function buildVeil() {
  const rings = 48,
    segments = 48;
  const position: number[] = [],
    colors: number[] = [],
    uv: number[] = [],
    indices: number[] = [];
  for (let i = 0; i <= rings; i++) {
    const depth = (i / rings - 0.5) * 2;
    const z = 17 * depth * Math.abs(depth);
    const d = Math.abs(z);
    const power = (0.27 + 0.9 * Math.exp(-((d - 4) ** 2) / 7)) * (1 - THREE.MathUtils.smoothstep(d, 5, 16));
    for (let j = 0; j <= segments; j++) {
      const a = (j / segments) * TAU;
      const r = 1 + 0.095 * Math.sin(a * 3 + z * 0.53) + 0.042 * Math.cos(a * 7 - z * 0.14);
      position.push(Math.cos(a) * r, Math.sin(a) * r, z);
      const light = power * (0.63 + 0.37 * Math.cos(a * 2 - z * 0.45));
      colors.push(light, light, light);
      uv.push(j / segments + z * 0.024, z * 0.098 + 0.048 * Math.cos(3 * a + z * 0.6));
      if (i < rings && j < segments) {
        const k = i * (segments + 1) + j;
        indices.push(k, k + 1, k + segments + 1, k + 1, k + segments + 2, k + segments + 1);
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  const material = new THREE.MeshBasicMaterial({
    map: plasmaTexture(),
    side: THREE.BackSide,
    vertexColors: true,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const veil = new THREE.Mesh(geometry, material);
  veil.frustumCulled = false;
  return veil;
}

/** 以相机为原点的三维航道，沿真实航向运动。旋转到侧面时能看到星流横穿视野。 */
export class WarpEffect {
  private readonly group = new THREE.Group();
  private readonly streaks = new LightRibbons(this.group, STREAMS);
  private veil: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial> | null = null;
  private readonly head = new THREE.Vector3();
  private readonly tail = new THREE.Vector3();
  private readonly axis = new THREE.Vector3();
  private readonly stars;

  constructor(scene: THREE.Scene) {
    const random = randomSequence(17);
    const palette = [0xa9faff, 0x4496ff, 0x7aaaff, 0xcefaff, 0x8579ff, 0xffc68c].map((c) => new THREE.Color(c));
    this.stars = Array.from({ length: STREAMS }, (_, i) => {
      const angle = TAU * random(),
        radius = 0.84 + random() * 0.85;
      return {
        x: radius * Math.cos(angle),
        y: radius * Math.sin(angle),
        phase: random(),
        speed: 0.3 + 0.54 * random(),
        width: 0.002 + 0.005 * random() ** 3,
        length: 0.32 + 2.8 * random() ** 3,
        energy: 0.14 + 1.7 * random() ** 4,
        color: palette[i % 19 === 0 ? 5 : i % 5],
      };
    });
    this.group.visible = false;
    scene.add(this.group);
  }

  /** 首次跃迁时再构建螺旋光幕，避免进入游戏初始化时同步计算噪声贴图卡顿主线程。 */
  private ensureVeil() {
    if (!this.veil) {
      this.veil = buildVeil();
      this.group.add(this.veil);
    }
    return this.veil;
  }

  update(flight: WarpFlight | null, distance: number, reduced: boolean, full: boolean): number {
    this.group.visible = !!flight && flight.speed > 0;
    if (!flight || !this.group.visible) return 0;
    const veil = this.ensureVeil();
    const { direction, speed, travel } = flight;
    const power = THREE.MathUtils.smoothstep(speed, 0, 1);
    this.group.quaternion.setFromUnitVectors(AXIS, this.axis.copy(direction));
    // 最近光丝也在舰体的外侧。由深度缓冲遮挡舰船背后的光带。
    this.group.scale.setScalar(Math.max(10, distance * 2.4));
    veil.material.opacity = power * (reduced ? 0.13 : 0.86);
    veil.material.map!.offset.y = reduced ? 0 : (travel * 0.22) % 1;
    veil.rotation.z = reduced ? 0 : travel * 0.085;
    if (!reduced) {
      const count = full ? STREAMS : STREAMS / 2;
      for (let i = 0; i < count; i++) {
        const star = this.stars[i];
        const t = (star.phase + travel * star.speed) % 1;
        const z = 10 - t * 20;
        const brightness = power * star.energy * Math.min(1, t * 9, (1 - t) * 9);
        this.head.set(star.x, star.y, z);
        this.tail.set(star.x, star.y, z + star.length * speed);
        // 远端光丝保持约一个像素的半宽，按覆盖率降低亮度以避免断续闪烁。
        const width = Math.max(star.width, Math.abs(z) * 0.0028);
        this.streaks.add(this.head, this.tail, width, star.color, (brightness * star.width) / width, 0, 1);
      }
    }
    this.streaks.flush();
    return reduced ? 0 : 13 * power;
  }

  dispose() {
    this.streaks.dispose();
    if (this.veil) {
      this.veil.geometry.dispose();
      this.veil.material.map?.dispose();
      this.veil.material.dispose();
      this.veil = null;
    }
    this.group.removeFromParent();
  }
}
