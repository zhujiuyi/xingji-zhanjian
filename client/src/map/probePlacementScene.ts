import * as THREE from 'three/webgpu';
import type { ProbeView, SignalView } from '@xj/shared/exploration/types';
import { AU_M } from '@xj/shared/formulas/exploration';
import type { Vec3 } from '@xj/shared/math/vec3';
import { probeCenter } from '../ui/exploration/explorationState';
import { MAP_FOV } from './levels';
import { MapCamera } from './mapCamera';

const Y_AXIS = new THREE.Vector3(0, 1, 0);
const Z_AXIS = new THREE.Vector3(0, 0, 1);

export interface ProbeDrag {
  id: number;
  origin: Vec3;
  start: THREE.Vector3;
  hit: THREE.Vector3;
  plane: THREE.Plane;
  vertical: boolean;
}

/** 星图探针视图以真实 AU 布局，和普通导航使用同一渲染器及轨道相机。 */
export class ProbePlacementScene {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(MAP_FOV, 1, 0.01, 800);
  readonly cam = new MapCamera();
  private readonly sphere = new THREE.SphereGeometry(1, 20, 12);
  private readonly rangeMaterial = new THREE.MeshBasicMaterial({ color: 0x72caff, wireframe: true, transparent: true, opacity: 0.22, depthWrite: false });
  private readonly estimateMaterial = new THREE.MeshBasicMaterial({ color: 0xffbc6b, wireframe: true, transparent: true, opacity: 0.45, depthWrite: false });
  private readonly pointMaterial = new THREE.MeshBasicMaterial({ color: 0xffbc6b });
  private readonly ringMaterial = new THREE.LineBasicMaterial({ color: 0xffbc6b });
  private readonly ring = new THREE.BufferGeometry().setFromPoints(Array.from({ length: 64 }, (_, i) => {
    const a = i / 64 * 2 * Math.PI;
    return new THREE.Vector3(Math.cos(a), Math.sin(a), 0);
  }));
  private readonly grid = new THREE.GridHelper(128, 128, 0x385775, 0x203446);
  private readonly range = new THREE.Mesh(this.sphere, this.rangeMaterial);
  private readonly estimate = new THREE.Group();
  private readonly markers = new Map<number, HTMLButtonElement>();
  private readonly origin: Vec3;
  private probes: readonly ProbeView[];
  private selectedId: number | null = null;
  private signal: SignalView | undefined;
  private preview: { id: number; pos: THREE.Vector3 } | null = null;
  private width = 0;
  private height = 0;

  constructor(probes: readonly ProbeView[], signal: SignalView | undefined) {
    this.probes = probes;
    this.origin = probeCenter(probes) ?? { x: 0, y: 0, z: 0 };
    this.scene.background = new THREE.Color(0x09121d);
    this.scene.add(this.grid, this.estimate, this.range);
    this.setSignal(signal);
    this.center();
    this.cam.snap();
  }

  setProbes(probes: readonly ProbeView[]): void {
    this.probes = probes;
  }

  setSignal(signal: SignalView | undefined): void {
    if (this.signal === signal) return;
    this.signal = signal;
    this.estimate.clear();
    const addPoint = (pos: Vec3, radius: number) => {
      const point = new THREE.Mesh(this.sphere, this.pointMaterial);
      point.position.copy(this.toAu(pos));
      point.scale.setScalar(Math.max(0.035, Math.min(0.25, radius / AU_M * 0.04)));
      this.estimate.add(point);
      if (radius > 0) {
        const bounds = new THREE.Mesh(this.sphere, this.estimateMaterial);
        bounds.position.copy(point.position);
        bounds.scale.setScalar(radius / AU_M);
        this.estimate.add(bounds);
      }
    };
    const estimate = signal?.estimate;
    if (signal?.resolved && signal.pos) addPoint(signal.pos, 0);
    else if (estimate?.shape === 'points') {
      for (const pos of estimate.points) addPoint(pos, estimate.radius);
    } else if (estimate?.shape === 'ring') {
      const ring = new THREE.LineLoop(this.ring, this.ringMaterial);
      const normal = new THREE.Vector3(estimate.normal.x, estimate.normal.y, estimate.normal.z).normalize();
      ring.quaternion.setFromUnitVectors(Z_AXIS, normal.lengthSq() > 0 ? normal : Y_AXIS);
      ring.position.copy(this.toAu(estimate.center));
      ring.scale.setScalar(estimate.radius / AU_M);
      this.estimate.add(ring);
    } else if (estimate) addPoint(estimate.center, estimate.radius);
  }

  select(id: number): void {
    this.selectedId = id;
  }

  bindMarker(id: number, marker: HTMLButtonElement | null): void {
    if (marker) this.markers.set(id, marker);
    else this.markers.delete(id);
  }

  center(): void {
    const center = this.toAu(probeCenter(this.probes) ?? this.origin);
    const radius = Math.max(1, ...this.probes.map((probe) => this.toAu(probe.pos).distanceTo(center) + probe.radiusAu));
    this.cam.flyTo(center, 2.8 * radius);
  }

  frame(dt: number, w: number, h: number): void {
    this.width = w;
    this.height = h;
    this.cam.update(dt);
    const p = this.cam.position();
    const target = this.cam.target;
    const camera = this.camera;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    camera.position.set(p.x, p.y, p.z);
    camera.lookAt(target.x, target.y, target.z);
    camera.updateMatrixWorld();

    this.range.visible = false;
    for (const probe of this.probes) {
      const pos = this.preview?.id === probe.id ? this.preview.pos : this.toAu(probe.pos);
      if (probe.id === this.selectedId) {
        this.range.visible = true;
        this.range.position.copy(pos);
        this.range.scale.setScalar(probe.radiusAu);
      }
      const marker = this.markers.get(probe.id);
      if (!marker) continue;
      const q = pos.clone().project(camera);
      marker.style.visibility = q.z > -1 && q.z < 1 && Math.abs(q.x) < 1 && Math.abs(q.y) < 1 ? 'visible' : 'hidden';
      marker.style.left = ((1 + q.x) * 50) + '%';
      marker.style.top = ((1 - q.y) * 50) + '%';
    }
  }

  beginDrag(id: number, x: number, y: number, vertical: boolean): ProbeDrag | null {
    const probe = this.probes.find((item) => item.id === id);
    if (!probe) return null;
    const start = this.toAu(probe.pos);
    const target = this.cam.target;
    const normal = vertical
      ? new THREE.Vector3(this.camera.position.x - target.x, 0, this.camera.position.z - target.z).normalize()
      : Y_AXIS;
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, start);
    const hit = this.pointOnPlane(x, y, plane);
    return hit ? { id, origin: probe.pos, start, hit, plane, vertical } : null;
  }

  drag(drag: ProbeDrag, x: number, y: number): Vec3 | null {
    const hit = this.pointOnPlane(x, y, drag.plane);
    if (!hit) return null;
    const delta = hit.sub(drag.hit);
    if (drag.vertical) delta.set(0, delta.y, 0);
    else delta.y = 0;
    const pos = drag.start.clone().add(delta);
    this.preview = { id: drag.id, pos };
    return {
      x: drag.origin.x + delta.x * AU_M,
      y: drag.origin.y + delta.y * AU_M,
      z: drag.origin.z + delta.z * AU_M,
    };
  }

  clearPreview(): void {
    this.preview = null;
  }

  dispose(): void {
    this.grid.dispose();
    this.sphere.dispose();
    this.ring.dispose();
    this.rangeMaterial.dispose();
    this.estimateMaterial.dispose();
    this.pointMaterial.dispose();
    this.ringMaterial.dispose();
  }

  private toAu(pos: Vec3): THREE.Vector3 {
    return new THREE.Vector3((pos.x - this.origin.x) / AU_M, (pos.y - this.origin.y) / AU_M, (pos.z - this.origin.z) / AU_M);
  }

  private pointOnPlane(x: number, y: number, plane: THREE.Plane): THREE.Vector3 | null {
    if (this.width < 1 || this.height < 1) return null;
    const ndc = new THREE.Vector3(x / this.width * 2 - 1, 1 - y / this.height * 2, 0.5);
    ndc.unproject(this.camera).sub(this.camera.position).normalize();
    const hit = new THREE.Ray(this.camera.position, ndc).intersectPlane(plane, new THREE.Vector3());
    return hit && Number.isFinite(hit.x) && Number.isFinite(hit.y) && Number.isFinite(hit.z) ? hit : null;
  }
}
