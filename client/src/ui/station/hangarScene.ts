import * as THREE from 'three/webgpu';
import { instantiate, loadModel } from '../../scene/assets';

/** 势力强调色（《系统流程补遗》4.2），机库打光用。 */
const ACCENT: Record<string, number> = { xuanqiong: 0xb23a3a, yaoguang: 0x6fb7ff, oseria: 0x8e6cff, nomos: 0xdde3ea };

/**
 * 简化机库（M1 工程决定 22）：暗色空间 + 当前舰船模型 + 按势力强调色打光，舰船缓慢转动。
 * 和太空场景共用一个 WebGPU 渲染器，停靠时代替太空场景渲染。
 */
export class HangarScene {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(45, 1, 0.5, 50_000);
  private holder = new THREE.Group();
  private visual = '';
  private length = 60;
  private readonly accent: THREE.PointLight;

  constructor() {
    this.scene.background = new THREE.Color(0x07090d);
    this.scene.add(new THREE.AmbientLight(0x8899aa, 0.5));
    const key = new THREE.DirectionalLight(0xffffff, 2.2);
    key.position.set(1, 1.5, 1);
    this.scene.add(key);
    this.accent = new THREE.PointLight(0xb23a3a, 3, 0, 0.5);
    this.scene.add(this.accent);
    const grid = new THREE.GridHelper(1, 24, 0x2a313b, 0x161b22);
    grid.name = 'floor';
    this.scene.add(grid);
    this.scene.add(this.holder);
  }

  /** 换成某艘舰船（模型名、长度 m、势力外观）。 */
  setShip(visual: string, length: number, faction: string): void {
    this.accent.color.setHex(ACCENT[faction] ?? 0xd4a64a);
    if (visual === this.visual) return;
    this.visual = visual;
    this.length = length;
    this.scene.remove(this.holder);
    this.holder = new THREE.Group();
    this.scene.add(this.holder);
    const floor = this.scene.getObjectByName('floor')!;
    floor.scale.setScalar(length * 4);
    floor.position.y = -length * 0.35;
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

  render(renderer: THREE.WebGPURenderer, w: number, h: number, dt: number): void {
    this.camera.aspect = w / Math.max(1, h);
    this.camera.updateProjectionMatrix();
    const d = this.length * 2.4;
    this.camera.position.set(d * 0.9, d * 0.35, d * 0.9);
    this.camera.lookAt(0, 0, 0);
    this.holder.rotation.y += dt * 0.15;
    renderer.render(this.scene, this.camera);
  }
}

export const hangar = new HangarScene();
