import * as THREE from 'three/webgpu';
import type { FactionKey } from '@xj/shared/config/types';
import { instantiate, loadModel } from '../../scene/assets';
import { buildHangarShell, HANGAR_LIGHTS } from './hangarThemes';

/**
 * 按空间站势力选用机库，当前舰船可拖动、缩放查看。
 * 和太空场景共用一个 WebGPU 渲染器，停靠时代替太空场景渲染。
 */
export class HangarScene {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(45, 1, 0.5, 50_000);
  private holder = new THREE.Group();
  private staging = new THREE.Group();
  private readonly shells = new Map<FactionKey, THREE.Group>();
  private visual = '';
  private length = 60;
  private yaw = 0.8;
  private pitch = 0.26;
  private distance = 2.4;
  private theme: FactionKey | null = null;
  private readonly accent: THREE.PointLight;

  constructor() {
    this.scene.add(new THREE.AmbientLight(0xc2ceda, 0.8));
    const key = new THREE.DirectionalLight(0xffffff, 2.2);
    key.position.set(1, 1.5, 1);
    this.scene.add(key);
    this.accent = new THREE.PointLight(0xb23a3a, 3, 0, 0.5);
    this.scene.add(this.accent);
    this.scene.add(this.staging);
    this.scene.add(this.holder);
    this.setTheme(null);
  }

  setTheme(faction: FactionKey | null): void {
    const next = faction ?? 'nomos';
    if (this.theme === next) return;
    this.theme = next;
    const lights = HANGAR_LIGHTS[next];
    this.scene.background = new THREE.Color(lights.sky);
    this.accent.color.setHex(lights.accent);
    let shell = this.shells.get(next);
    if (!shell) {
      shell = buildHangarShell(next);
      this.shells.set(next, shell);
    }
    this.staging.clear();
    this.staging.add(shell);
    this.staging.scale.setScalar(this.length);
  }

  /** 换成某艘舰船（模型名、长度 m）。 */
  setShip(visual: string, length: number): void {
    if (visual === this.visual) return;
    this.visual = visual;
    this.length = length;
    this.camera.far = Math.max(50_000, length * 12);
    this.scene.remove(this.holder);
    this.holder = new THREE.Group();
    this.scene.add(this.holder);
    this.staging.scale.setScalar(length);
    this.accent.position.set(-length * 1.5, length * 0.6, -length);
    void loadModel(visual).then((g) => {
      if (!g || this.visual !== visual) return;
      this.holder.add(instantiate(g, length));
    });
  }

  clearShip(): void {
    this.visual = '';
    this.holder.clear();
  }

  rotate(dx: number, dy: number): void {
    this.yaw -= dx * 0.006;
    this.pitch = THREE.MathUtils.clamp(this.pitch + dy * 0.005, -0.05, 0.85);
  }

  zoom(delta: number): void {
    this.distance = THREE.MathUtils.clamp(this.distance * Math.exp(delta * 0.001), 1.2, 4.5);
  }

  render(renderer: THREE.WebGPURenderer, w: number, h: number): void {
    this.camera.aspect = w / Math.max(1, h);
    this.camera.updateProjectionMatrix();
    const d = this.length * this.distance;
    const horizontal = d * Math.cos(this.pitch);
    this.camera.position.set(horizontal * Math.cos(this.yaw), d * Math.sin(this.pitch), horizontal * Math.sin(this.yaw));
    this.camera.lookAt(0, 0, 0);
    renderer.render(this.scene, this.camera);
  }
}

export const hangar = new HangarScene();
