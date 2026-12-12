import * as THREE from 'three/webgpu';

/** View-facing, tapered additive ribbons. Vertices stay camera-relative, even at warp distances. */
export class LightRibbons {
  private readonly geometry = new THREE.BufferGeometry();
  private readonly position: THREE.BufferAttribute;
  private readonly rgb: THREE.BufferAttribute;
  private readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  private readonly axis = new THREE.Vector3();
  private readonly side = new THREE.Vector3();
  private used = 0;
  constructor(
    parent: THREE.Object3D,
    private readonly capacity: number,
  ) {
    this.position = new THREE.BufferAttribute(new Float32Array(capacity * 18), 3).setUsage(THREE.DynamicDrawUsage);
    this.rgb = new THREE.BufferAttribute(new Float32Array(capacity * 18), 3).setUsage(THREE.DynamicDrawUsage);
    const indices: number[] = [];
    for (let i = 0; i < capacity; i++) {
      const a = i * 6;
      indices.push(a, a + 1, a + 3, a + 1, a + 4, a + 3, a + 1, a + 2, a + 4, a + 2, a + 5, a + 4);
    }
    this.geometry.setIndex(indices);
    this.geometry.setAttribute('position', this.position);
    this.geometry.setAttribute('color', this.rgb);
    this.geometry.setDrawRange(0, 0);
    this.mesh = new THREE.Mesh(
      this.geometry,
      new THREE.MeshBasicMaterial({
        transparent: true,
        blending: THREE.AdditiveBlending,
        vertexColors: true,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    this.mesh.material.forceSinglePass = true;
    this.mesh.frustumCulled = false;
    parent.add(this.mesh);
  }
  add(head: THREE.Vector3, tail: THREE.Vector3, width: number, color: THREE.Color, power: number, tailPower = 0) {
    if (this.used >= this.capacity || power <= 0) return;
    this.axis.subVectors(head, tail);
    this.side.crossVectors(this.axis, head);
    if (this.side.lengthSq() < 1e-10) return;
    this.side.setLength(width);
    const offset = this.used++ * 6;
    for (let i = 0; i < 6; i++) {
      const front = i < 3;
      const v = front ? head : tail,
        scale = ((i % 3) - 1) * (front ? 1 : 0.33);
      this.position.setXYZ(offset + i, v.x + scale * this.side.x, v.y + scale * this.side.y, v.z + scale * this.side.z);
      const light = i % 3 === 1 ? (front ? power : tailPower) : 0;
      this.rgb.setXYZ(offset + i, color.r * light, color.g * light, color.b * light);
    }
  }
  flush() {
    this.mesh.visible = this.used > 0;
    this.geometry.setDrawRange(0, this.used * 12);
    if (this.used)
      for (const attr of [this.position, this.rgb]) {
        attr.clearUpdateRanges();
        attr.addUpdateRange(0, this.used * 18);
        attr.needsUpdate = true;
      }
    this.used = 0;
  }
  dispose() {
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this.mesh.material.dispose();
  }
}
