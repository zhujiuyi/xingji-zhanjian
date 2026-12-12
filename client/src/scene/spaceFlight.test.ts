import { describe, expect, it } from 'vitest';
import * as THREE from 'three/webgpu';
import { dist, norm, sub } from '@xj/shared/math/vec3';
import { warpFlight } from '../game/warpFlight';
import { CameraController } from './cameraController';
import { DynamicInstances } from './dynamicInstances';

const center = { x: -117443601611.7, y: -2155478276.5, z: 32126266252.9 };
const route = { from: center, to: { x: 1.3e12, y: 5e10, z: 4e11 }, start: 100, duration: 16 };

describe('太空模型与镜头', () => {
  it('同一网格的单舰和编队分别绘制，实例缓冲容量恒定', () => {
    const hull = new THREE.BoxGeometry(),
      material = new THREE.MeshBasicMaterial();
    const solo = new DynamicInstances(hull, material, 16);
    const squad = new DynamicInstances(hull, material, 16);
    solo.publish(1);
    squad.publish(6);
    expect(solo.count).toBe(16);
    expect(solo.geometry.instanceCount).toBe(1);
    expect(squad.geometry.instanceCount).toBe(6);
    expect(solo.geometry.getAttribute('position').count).toBe(hull.getAttribute('position').count);
    squad.publish(3);
    expect(squad.count).toBe(16);
    expect(squad.geometry.instanceCount).toBe(3);
    expect(solo.geometry.instanceCount).toBe(1);
    solo.dispose();
    squad.dispose();
    hull.dispose();
    material.dispose();
  });

  it('最近距离环绕逃生舱与跟踪目标时都对准座舰', () => {
    const cam = new CameraController();
    cam.setShipLength(5);
    cam.zoom(-1800);
    expect(cam.dist).toBeCloseTo(6.75);
    for (const tracked of [null, route.to]) {
      cam.rotate(372, 93);
      const pose = cam.pose(center, null, tracked);
      expect(dist(pose.look, norm(sub(center, pose.pos)))).toBeLessThan(0.00001);
    }
    cam.trackId = 7;
    cam.rotate(28, 14);
    expect(cam.trackId).toBeNull();
    cam.reset();
    expect(cam.dist).toBeCloseTo(16.875);
  });

  it('加速、巡航与减速按航程推进，退出后恢复原取景', () => {
    const cam = new CameraController();
    cam.setShipLength(45);
    const initial = cam.pose(center);
    const frames = [102, 108, 114].map((t) => warpFlight(route, t));
    expect(frames.map((f) => f.stage)).toEqual(['加速', '巡航', '减速']);
    expect(frames.map((f) => f.speed)).toEqual([0.5, 1, 0.5]);
    expect(frames[1].progress).toBeCloseTo(0.5);
    expect(frames[1].remaining).toBeCloseTo(dist(center, route.to) / 2);
    for (const frame of frames) {
      const pose = cam.pose(center, frame);
      expect(dist(pose.look, norm(sub(center, pose.pos)))).toBeLessThan(0.00001);
    }
    expect(cam.pose(center)).toEqual(initial);
  });
});
