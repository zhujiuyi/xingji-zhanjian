import * as THREE from 'three/webgpu';
import type { FactionKey } from '@xj/shared/config/types';
import { instantiate, loadModel } from '../../scene/assets';
import { buildMetallicEnv, createBloomRenderer, type BloomRenderer } from '../../scene/environment';
import { currentQuality } from '../../scene/graphicsQuality';
import { useDesktop } from '../../state/desktop';
import { contactShadow } from './dockDetails';
import { buildHangarShell, HANGAR_LIGHTS, resolveHangarStyle, type HangarStyle } from './hangarThemes';

/** 创建停机库里缓慢漂浮的微尘粒子，增强工业巨型空间的景深与氛围感。 */
function buildHangarDust(): THREE.Points {
  const count = 260;
  const pos = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    pos[i * 3] = (Math.random() - 0.5) * 9.5;
    pos[i * 3 + 1] = Math.random() * 3.6 - 0.3;
    pos[i * 3 + 2] = (Math.random() - 0.5) * 11;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const mat = new THREE.PointsMaterial({
    color: 0xa6d8ff,
    size: 0.045,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  return new THREE.Points(geo, mat);
}

/**
 * 工业级 3D 空间站船坞机库：
 * - 按空间站原始建筑类型选用 6 套差异化机库（四大势力 / 中立商港 / 玩家星城），不随星系易主变化；
 * - 接入金属 IBL 环境反射、4 点影视级布光、景深指数雾与 HDR Bloom 辉光；
 * - 支持自由拖拽环视、滚轮缩放以及柔和的待机巡航镜头。
 */
export class HangarScene {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(42, 1, 0.5, 50_000);
  private holder = new THREE.Group();
  private staging = new THREE.Group();
  private readonly dust = buildHangarDust();
  private readonly shells = new Map<HangarStyle, THREE.Group>();
  private visual = '';
  private length = 60;
  private yaw = .69;
  private pitch = .29;
  private distance = 1.56;
  private readonly reducedPreference = typeof matchMedia==='function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  private arrival = 0;
  private readonly shadow = contactShadow();
  private readonly scan = new THREE.Mesh(
    new THREE.PlaneGeometry(1.18,.005),
    new THREE.MeshBasicMaterial({color:0x74dfff,transparent:true,blending:THREE.AdditiveBlending,depthWrite:false}),
  );
  private style: HangarStyle | null = null;
  private lastInteractAt = 0;
  private elapsed = 0;

  private readonly hemi = new THREE.HemisphereLight(0xa4cbe8, 0x161f2c, 0.55);
  private readonly key = new THREE.DirectionalLight(0xf2f7ff, 2.8);
  private readonly rim = new THREE.DirectionalLight(0x4fd1ff, 2.1);
  private readonly deckBounce = new THREE.PointLight(0x4fd1ff, 3.2, 0, 1.1);
  private readonly fog = new THREE.FogExp2(0x0a1420, 0.0022);

  private envTex: THREE.Texture | null = null;
  private bloomPipeline: BloomRenderer | null = null;
  private envBoundTo: THREE.WebGPURenderer | null = null;
  private isWebGPU = false;
  private lastW = 0;
  private lastH = 0;

  constructor() {
    this.scene.fog = this.fog;
    this.scene.add(this.hemi);
    this.key.position.set(1.1, 1.9, 1.3);
    this.scene.add(this.key);
    this.rim.position.set(-1.4, 0.9, -1.6);
    this.scene.add(this.rim);
    this.scene.add(this.deckBounce);
    this.scan.rotation.x=-Math.PI/2;
    this.staging.add(this.dust,this.shadow,this.scan);
    this.scene.add(this.staging);
    this.scene.add(this.holder);
    this.setTheme(null);
  }

  /** 按空间站建造类型切换机库建筑风格（兼容仅传 ownerFaction 的旧调用）。 */
  setTheme(ownerFaction: FactionKey | null, stationType?: string | null, isPlayer = false): void {
    const next = resolveHangarStyle(ownerFaction, stationType, isPlayer);
    if (this.style === next) return;
    this.style = next;
    const p = HANGAR_LIGHTS[next];
    this.scene.background = new THREE.Color(p.sky);
    this.fog.color.setHex(p.fog);
    this.key.color.setHex(p.keyLight);
    this.rim.color.setHex(p.rimLight);
    this.deckBounce.color.setHex(p.accent);
    (this.dust.material as THREE.PointsMaterial).color.setHex(p.secondary);

    let shell = this.shells.get(next);
    if (!shell) {
      shell = buildHangarShell(next);
      this.shells.set(next, shell);
    }
    this.staging.clear();
    this.staging.add(shell);
    this.staging.add(this.dust,this.shadow,this.scan);
    this.applyScale();
  }

  private applyScale(): void {
    const L = Math.max(20, this.length);
    this.staging.scale.setScalar(L);
    this.key.position.set(L * 1.4, L * 2.4, L * 1.6);
    this.rim.position.set(-L * 1.8, L * 1.1, -L * 2.0);
    this.deckBounce.position.set(0, -L * 0.42, 0);
    this.deckBounce.distance = L * 6;
    // 雾气密度随舰船与机库尺度反比缩放，保证护卫舰和旗舰拥有一致的空间纵深感
    this.fog.density = 0.095 / L;
  }

  arrive() {
    this.arrival=1;
    this.lastInteractAt=performance.now();
  }

  /** 换成某艘舰船（模型名、长度 m）。 */
  setShip(visual: string, length: number): void {
    if (visual === this.visual) return;
    this.visual = visual;
    this.length = length;
    this.camera.near = Math.max(0.5, length * 0.015);
    this.camera.far = Math.max(50_000, length * 18);
    this.scene.remove(this.holder);
    this.holder = new THREE.Group();
    this.scene.add(this.holder);
    this.applyScale();
    void loadModel(visual).then((g) => {
      if (!g || this.visual !== visual) return;
      const shipObj = instantiate(g, length);
      // 稍微悬停在发光停机对接环上方，留出清晰的悬浮感与底部反光空间
      shipObj.position.y = length * 0.02;
      this.holder.add(shipObj);
      this.arrive();
    });
  }

  clearShip(): void {
    this.visual = '';
    this.holder.clear();
  }

  rotate(dx: number, dy: number): void {
    this.arrival=0;
    this.lastInteractAt = performance.now();
    this.yaw -= dx * 0.0055;
    this.pitch = THREE.MathUtils.clamp(this.pitch + dy * 0.0045, 0.03, 0.78);
  }

  zoom(delta: number): void {
    this.arrival=0;
    this.lastInteractAt = performance.now();
    this.distance = THREE.MathUtils.clamp(this.distance * Math.exp(delta * 0.001), 1.15, 3.8);
  }

  private ensurePipeline(renderer: THREE.WebGPURenderer): void {
    if (this.envBoundTo === renderer) return;
    this.envBoundTo = renderer;
    this.isWebGPU = !!(renderer.backend as { isWebGPUBackend?: boolean })?.isWebGPUBackend;
    this.envTex?.dispose();
    this.bloomPipeline?.dispose();
    this.envTex = buildMetallicEnv(renderer, 'hangar');
    if (this.envTex) this.scene.environment = this.envTex;
    this.bloomPipeline = this.isWebGPU ? createBloomRenderer(renderer, this.scene, this.camera, 0.44, 0.38, 0.86) : null;
  }

  render(renderer: THREE.WebGPURenderer, w: number, h: number, dt = 0.016): void {
    this.ensurePipeline(renderer);
    this.elapsed += dt;
    const reduced = useDesktop.getState().prefs.reducedMotion || this.reducedPreference?.matches;
    this.arrival = reduced ? 0 : Math.max(0,this.arrival-dt/1.55);
    const easing=this.arrival*this.arrival*(3-2*this.arrival);
    this.shadow.visible=this.holder.children.length>0;
    // Only the incoming docking alignment sweep moves across the landing surface.
    this.scan.visible=this.shadow.visible && this.arrival>0 && currentQuality().starGlow;
    if(this.scan.visible){
      this.scan.position.set(0,-.602,.86-1.72*easing);
      this.scan.material.opacity=Math.sin(this.arrival*Math.PI)*.86;
    }
    this.holder.position.y=-.085*this.length;
    // 无拖拽 2 秒后开启极轻柔的电影感环绕巡航，让船坞充满呼吸感
    if (!reduced) {
      if (performance.now() - this.lastInteractAt > 2000) {
        this.yaw += dt * 0.037;
      }
      this.dust.rotation.y = this.elapsed * 0.012;
      this.holder.position.y += Math.sin(this.elapsed * 0.9) * this.length * 0.006;
    }

    if (this.lastW !== w || this.lastH !== h) {
      this.lastW = w;
      this.lastH = h;
      this.camera.aspect = w / Math.max(1, h);
      this.camera.updateProjectionMatrix();
    }
    const d = this.length * (this.distance+.49*easing);
    const pitch=this.pitch+.095*easing;
    const horizontal = d * Math.cos(pitch);
    this.camera.position.set(
      horizontal * Math.cos(this.yaw),
      d * Math.sin(pitch),
      horizontal * Math.sin(this.yaw),
    );
    // 视线略微向右偏置一点点，让停在中央偏左的战舰与右侧停泊控制台形成平衡的黄金构图
    this.camera.lookAt(this.length * .14*Math.sin(this.yaw),-this.length * .065,-this.length * .14*Math.cos(this.yaw));

    const allowBloom = currentQuality().bloom && this.isWebGPU;
    if (this.bloomPipeline) this.bloomPipeline.render(allowBloom);
    else renderer.render(this.scene, this.camera);
  }
}

export const hangar = new HangarScene();
