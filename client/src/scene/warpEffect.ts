import * as THREE from 'three/webgpu';
import { len, norm, sub, type Vec3 } from '@xj/shared/math/vec3';
import { renderPos } from '../net/prediction';
import type { World } from '../state/world';

/**
 * 生成丝滑羽化的 EVE 曲速场能量膜贴图：
 * 上下两端彻底羽化为全透明（无硬切割边），内部是极柔和的横向波纹薄雾，
 * 避免粗硬条纹造成满屏凌乱。
 */
function buildWarpFieldTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const w = 512;
  const h = 512;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.clearRect(0, 0, w, h);

  // 1. 细腻的纵向等离子体柔雾流线（高斯柔边，不用实心方块）
  for (let i = 0; i < 64; i++) {
    const x = (i / 64) * w;
    const bandW = 6 + ((i * 19) % 14);
    const y = (i * 131) % h;
    const bandH = 140 + ((i * 73) % 220);
    const alpha = 0.035 + ((i * 29) % 10) * 0.008;

    const g = ctx.createRadialGradient(x, y, 1, x, y, bandH * 0.5);
    g.addColorStop(0, `rgba(140, 232, 255, ${alpha})`);
    g.addColorStop(0.45, `rgba(62, 182, 255, ${alpha * 0.55})`);
    g.addColorStop(1, 'rgba(30, 120, 220, 0)');

    ctx.save();
    ctx.translate(x, y);
    ctx.scale(bandW / (bandH * 0.5), 1);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, bandH * 0.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // 2. 顶部和底部柔和渐变遮罩，让曲速泡两端平滑消隐进太空
  ctx.globalCompositeOperation = 'destination-in';
  const mask = ctx.createLinearGradient(0, 0, 0, h);
  mask.addColorStop(0, 'rgba(255,255,255,0)');
  mask.addColorStop(0.18, 'rgba(255,255,255,0.85)');
  mask.addColorStop(0.5, 'rgba(255,255,255,1)');
  mask.addColorStop(0.82, 'rgba(255,255,255,0.85)');
  mask.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = mask;
  ctx.fillRect(0, 0, w, h);
  ctx.globalCompositeOperation = 'source-over';

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2, 1);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const STREAK_COUNT = 96;
const UP_Y = new THREE.Vector3(0, 1, 0);

/**
 * EVE 风格克制高科感 3D 跃迁特效：
 * - 曲速力场泡：柔和半透明的椭球能量膜包裹在舰船周围，中央完全通透不遮挡座舰；
 * - 量子星流针：96 条极细的平行青白光丝在外围中空通道高速掠过，绝不杂乱遮眼；
 * - 动态视场角：柔和拉伸 60° → 70°，出跃迁时平滑收拢。
 */
export class WarpEffect {
  readonly group = new THREE.Group();
  private readonly bubble: THREE.Mesh;
  private readonly bubbleMat: THREE.MeshBasicMaterial;
  private readonly coreGlow: THREE.Mesh;
  private readonly coreMat: THREE.MeshBasicMaterial;
  private readonly tex: THREE.CanvasTexture | null;
  private readonly streaks: THREE.LineSegments;
  private readonly streakPos = new Float32Array(STREAK_COUNT * 6);
  private readonly streakCol = new Float32Array(STREAK_COUNT * 6);
  private readonly streakSeed = new Float32Array(STREAK_COUNT * 4);
  private readonly streakMat: THREE.LineBasicMaterial;
  private readonly dir = new THREE.Vector3(0, 0, 1);
  private readonly quat = new THREE.Quaternion();
  private intensity = 0;
  private phase = 0;

  constructor(scene: THREE.Scene) {
    this.tex = buildWarpFieldTexture();

    // 1. 拉长的柔和曲速力场泡（围绕舰船形成泪滴状等离子力场外壳）
    const bubbleGeo = new THREE.SphereGeometry(1, 36, 28);
    bubbleGeo.scale(1.65, 4.6, 1.65);
    this.bubbleMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(0x52c8ff).multiplyScalar(1.15),
      map: this.tex ?? undefined,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.bubble = new THREE.Mesh(bubbleGeo, this.bubbleMat);
    this.group.add(this.bubble);

    // 2. 舰船尾部微弱曲速引擎核心蓝白光晕
    const coreGeo = new THREE.SphereGeometry(0.42, 16, 12);
    coreGeo.scale(1, 2.2, 1);
    this.coreMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(0x9eeaff).multiplyScalar(1.35),
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.coreGlow = new THREE.Mesh(coreGeo, this.coreMat);
    this.coreGlow.position.set(0, -0.75, 0);
    this.group.add(this.coreGlow);

    // 3. 96 条极细平行量子星流针（严格分布在中空外环 r = 2.4..7.2，绝不戳到船体和镜头正中）
    for (let i = 0; i < STREAK_COUNT; i++) {
      const angle = (i / STREAK_COUNT) * Math.PI * 2 + (Math.random() - 0.5) * 0.25;
      const radius = 2.4 + Math.random() * 5.0;
      const y = (Math.random() - 0.5) * 28;
      const speed = 0.75 + Math.random() * 0.7;
      this.streakSeed[i * 4] = Math.cos(angle) * radius;
      this.streakSeed[i * 4 + 1] = Math.sin(angle) * radius;
      this.streakSeed[i * 4 + 2] = y;
      this.streakSeed[i * 4 + 3] = speed;
    }
    const lineGeo = new THREE.BufferGeometry();
    lineGeo.setAttribute('position', new THREE.BufferAttribute(this.streakPos, 3).setUsage(THREE.DynamicDrawUsage));
    lineGeo.setAttribute('color', new THREE.BufferAttribute(this.streakCol, 3).setUsage(THREE.DynamicDrawUsage));
    this.streakMat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.streaks = new THREE.LineSegments(lineGeo, this.streakMat);
    this.streaks.frustumCulled = false;
    this.group.add(this.streaks);

    this.group.visible = false;
    scene.add(this.group);
  }

  /** 每帧更新跃迁泡、平行星流与强度，返回建议的相机 FOV 增量（度）。 */
  update(camWorld: Vec3, world: World, dt: number, reducedMotion = false): number {
    const me = world.me();
    const state = me?.pred.motion.state;
    const target = state === 'warping' ? 1 : state === 'warpPrep' ? 0.25 : 0;
    const rate = target > this.intensity ? 2.6 : 2.8;
    this.intensity += (target - this.intensity) * Math.min(1, dt * rate);
    if (this.intensity < 0.01 || !me) {
      this.intensity = 0;
      this.group.visible = false;
      return 0;
    }

    this.group.visible = true;
    const myPos = renderPos(me.pred);
    const rel = sub(myPos, camWorld);
    this.group.position.set(rel.x, rel.y, rel.z);

    const v = me.pred.vel;
    if (len(v) > 1) {
      const n = norm(v);
      this.dir.set(n.x, n.y, n.z);
    }
    this.quat.setFromUnitVectors(UP_Y, this.dir);
    this.group.quaternion.copy(this.quat);

    const shipLen = Math.max(40, me.snap.radius * 2);
    this.group.scale.setScalar(shipLen * 0.95);

    const scroll = reducedMotion ? 0.45 : 1.6 + this.intensity * 3.2;
    this.phase += dt * scroll;
    if (this.tex) {
      this.tex.offset.y = -this.phase * 0.35;
    }
    this.bubble.rotation.y = this.phase * 0.08;

    // 克制柔和的透明度：通透高级、绝不糊屏
    this.bubbleMat.opacity = this.intensity * 0.46;
    this.coreMat.opacity = this.intensity * 0.32;
    this.streakMat.opacity = this.intensity * 0.62;

    const streakLen = (0.45 + this.intensity * 1.9) * (reducedMotion ? 0.4 : 1);
    for (let i = 0; i < STREAK_COUNT; i++) {
      const sx = this.streakSeed[i * 4];
      const sz = this.streakSeed[i * 4 + 1];
      let sy = this.streakSeed[i * 4 + 2] - dt * (7 + this.intensity * 26) * this.streakSeed[i * 4 + 3];
      if (sy < -14) sy += 28;
      this.streakSeed[i * 4 + 2] = sy;

      // 越靠近前后两端越淡，头亮尾暗，呈现极细腻的流光针效果
      const edgeFade = Math.max(0, 1 - Math.abs(sy) / 14);
      const o = i * 6;
      this.streakPos[o] = sx;
      this.streakPos[o + 1] = sy;
      this.streakPos[o + 2] = sz;
      this.streakPos[o + 3] = sx;
      this.streakPos[o + 4] = sy + streakLen;
      this.streakPos[o + 5] = sz;

      // 尾部（淡冷蓝）→ 头部（柔青白）
      this.streakCol[o] = 0.25 * edgeFade;
      this.streakCol[o + 1] = 0.65 * edgeFade;
      this.streakCol[o + 2] = 0.95 * edgeFade;
      this.streakCol[o + 3] = 0.78 * edgeFade;
      this.streakCol[o + 4] = 0.95 * edgeFade;
      this.streakCol[o + 5] = 1.0 * edgeFade;
    }
    (this.streaks.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    (this.streaks.geometry.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;

    return reducedMotion ? 0 : this.intensity * 10;
  }

  dispose(): void {
    this.tex?.dispose();
    this.bubble.geometry.dispose();
    this.bubbleMat.dispose();
    this.coreGlow.geometry.dispose();
    this.coreMat.dispose();
    this.streaks.geometry.dispose();
    this.streakMat.dispose();
  }
}
