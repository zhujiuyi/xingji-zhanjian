import { describe, expect, it } from 'vitest';
import { designFor } from './catalog';
import { Yard } from './mesh';
import { shell } from './skin';
import { processModel } from '../modelPipeline';
import { sceneLengths } from './inventory';
import { sceneTier, triangleBudget } from '../modelMath';

describe('曲面舰船与空间站', () => {
  it('场景登记表里的物体都能从代码创建，压缩和减面保留矿种贴图坐标', async () => {
    for (const [name, targetLength] of sceneLengths) {
      const job = {
        name,
        dir: '场景物体',
        src: '',
        targetLength,
        weaponCount: 0,
        engines: false,
        budget: triangleBudget(sceneTier(name)),
      };
      const design = designFor(job)!;
      expect(design, name).toBeDefined();
      if (!name.startsWith('小行星_')) continue;
      const result = await processModel(job, { meshopt: true, ktx2: true }, design.make().document());
      for (const bytes of [result.base, ...result.lods]) {
        const glb = Buffer.from(bytes);
        const data = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
        const attrs = data.meshes[0].primitives[0].attributes;
        expect(data.accessors[attrs.TEXCOORD_0].count).toBe(data.accessors[attrs.POSITION].count);
      }
    }
  });

  it('冰晶、货箱、残骸和飞行特效能直接输出三级模型', async () => {
    for (const name of ['冰山_星髓冰', '密封货箱', '舰船残骸_旗舰', '导弹_曜光']) {
      const job = {
        name,
        dir: '场景物体',
        src: '',
        targetLength: sceneLengths.get(name)!,
        weaponCount: 0,
        budget: triangleBudget(sceneTier(name)),
        engines: name.startsWith('导弹_'),
      };
      const frame = designFor(job)!.make();
      const result = await processModel(
        { ...job, attach: { engines: frame.engines } },
        { meshopt: true, ktx2: true },
        frame.document(),
      );
      expect(Math.max(...result.stats.size)).toBeCloseTo(job.targetLength, 1);
      expect(result.lods).toHaveLength(2);
      expect(result.stats.trianglesBase).toBeLessThanOrEqual(job.budget);
    }
  });
  it('同一船体沿圆周共享顶点和连续法线', () => {
    const g = new Yard();
    shell(
      g,
      [
        [-2, 0, 0, 1, 1],
        [2, 0, 0, 1, 1],
      ],
      'coat',
      32,
      4,
      1,
    );
    const mesh = g.document().getRoot().listMeshes()[0].listPrimitives()[0];
    const normals = mesh.getAttribute('NORMAL')!;
    for (let i = 0; i < 32; i++) {
      const n = normals.getElement(i, [0, 0, 0]);
      const next = normals.getElement((i + 1) % 32, [0, 0, 0]);
      expect(Math.hypot(...n)).toBeCloseTo(1);
      expect(n[0] * next[0] + n[1] * next[1]).toBeGreaterThan(0.98);
    }
  });

  it('启程的四套涂装共用曲面母模，保留舰长、喷口和两级低模', async () => {
    const job = {
      name: '启程_玄穹',
      src: '',
      dir: '舰船',
      targetLength: 45,
      budget: 20000,
      weaponCount: 2,
      engines: true,
    };
    const designs = ['玄穹', '曜光', '奥瑟里亚', '诺摩斯'].map((f) => designFor({ ...job, name: '启程_' + f })!);
    expect(new Set(designs.map((d) => d.id)).size).toBe(1);
    expect(new Set(designs.map((d) => d.paint.coat)).size).toBe(4);
    const yard = designs[0].make();
    const result = await processModel(
      { ...job, attach: { engines: yard.engines } },
      { meshopt: true, ktx2: true },
      yard.document(),
    );
    expect(Math.max(...result.stats.size)).toBe(45);
    expect(result.attach.engines).toHaveLength(3);
    expect(result.lods).toHaveLength(2);
    expect(result.stats.trianglesBase).toBeLessThanOrEqual(job.budget);
    expect(result.stats.trianglesLods[1]).toBeLessThan(result.stats.trianglesLods[0]);
  });
});
