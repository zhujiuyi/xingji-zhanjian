import * as THREE from 'three/webgpu';

/**
 * r171 的节点渲染器用 InstancedMesh.count 构造矩阵缓冲区，且只有 count > 1
 * 时才在着色器缓存键中加入对象编号。把可见数量直接写到 count 会让单个实例
 * 和普通网格复用错误的变换。保留固定容量，通过每批独立的几何体控制实际绘制数。
 * 材质沿用原模型。每批独立持有顶点和索引，扩容释放旧几何体时不会销毁其他批次的 GPU 缓冲区。
 */
export class DynamicInstances extends THREE.InstancedMesh<THREE.InstancedBufferGeometry> {
  constructor(source: THREE.BufferGeometry, material: THREE.Material | THREE.Material[], capacity: number) {
    const geometry = new THREE.InstancedBufferGeometry();
    THREE.BufferGeometry.prototype.copy.call(geometry, source);
    geometry.instanceCount = 0;
    super(geometry, material, Math.max(2, capacity));
    this.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.frustumCulled = false;
    this.visible = false;
  }

  publish(n: number) {
    this.geometry.instanceCount = n;
    this.visible = n > 0;
    if (n) {
      this.instanceMatrix.needsUpdate = true;
      if (this.instanceColor) this.instanceColor.needsUpdate = true;
    }
  }

  override dispose() {
    this.geometry.dispose();
    super.dispose();
    return this;
  }
}
