import { dark, edge, ink, origin, steel, TAU, Yard, type V } from './mesh';
import { shell, torus, type Inlay } from './skin';

// Use continuous functions of direction so craters and ridges cross the UV seam.
function asteroid(name: string) {
  const g = new Yard(true);
  const sharp = name === '小行星_尖',
    elongated = name === '小行星_长';
  const phase = sharp ? 1.7 : elongated ? 3.3 : 0.35;
  const pits = Array.from({ length: 18 }, (_, i) => {
    const h = (2 * (i + 0.5)) / 18 - 1,
      a = phase + i * 2.399963,
      w = Math.sqrt(1 - h * h);
    return [w * Math.cos(a), w * Math.sin(a), h, 0.09 + 0.057 * (i % 5)];
  });
  const relief: number[][] = [];
  const rows = Array.from({ length: 45 }, (_, j) => {
    relief.push([]);
    const angle = (j / 44 - 0.5) * (Math.PI - 0.012),
      z = Math.sin(angle),
      radial = Math.cos(angle);
    return Array.from({ length: 80 }, (_, i): V => {
      const x = radial * Math.cos((i * TAU) / 80),
        y = radial * Math.sin((i * TAU) / 80);
      let r = 0.93 + 0.09 * Math.sin(x * 4 + y * 3 + phase) * Math.cos(5 * z - 1.3 * y);
      for (let k = 0; k < 4; k++) {
        const f = 5.4 * 2 ** k;
        r +=
          (0.071 / 1.8 ** k) *
          Math.sin(f * (x + 0.36 * z) + phase) *
          Math.cos((y - 0.24 * x) * f) *
          Math.sin((z - 0.43 * y) * f + phase);
      }
      let exposure = 0.57 + 0.2 * Math.sin(54 * x + 16 * y - 21 * z) * Math.cos(37 * y + 15 * z);
      for (const [a, b, c, d] of pits) {
        const q = Math.sqrt(Math.max(0, 2 - 2 * (a * x + b * y + c * z))) / d;
        if (q < 1.5) {
          const rim = Math.exp(-((q - 1) ** 2) * 24),
            basin = Math.max(0, 1 - q * q) ** 2;
          r += d * (0.21 * rim - 0.48 * basin);
          exposure += 0.46 * rim - 0.54 * basin;
        }
      }
      relief[j].push(Math.max(0.08, Math.min(1, exposure + (r - 0.94) * 2)));
      const waist = elongated ? 0.53 - 0.16 * Math.exp(-((z + 0.15) ** 2) * 11) : sharp ? 0.78 - 0.39 * z : 1;
      return [r * x * waist + 0.09 * z * z, r * y * waist * 0.84 + 0.07 * Math.sin(4 * z), r * z * (sharp ? 1.22 : 1)];
    });
  });
  g.smooth(rows, 'mineral', true, relief);
  return g;
}

const crystals: Record<string, [number, number, number, number]> = {
  冰山_蓝冰: [0x1f659a, 0x52b8e6, 0xc3f9ff, 6],
  冰山_白霜冰: [0x6885a7, 0xb8ddec, 0xe8fcff, 9],
  冰山_暗冰: [0x111631, 0x344169, 0x7066bf, 5],
  冰山_星髓冰: [0x365379, 0x8286db, 0x91f4fc, 7],
};
function ice(name: string) {
  const g = new Yard(true),
    [deep, mid, tip, count] = crystals[name];
  // Faceted crystals grow out of a continuous blue core. Vary the orientation,
  // thickness and facet count independently for each deposit.
  g.turn(origin, 'x', -1.62 + (count - 6) * 0.07, () => {
    g.loft(
      [
        [-17, 0, 0, 7, 8],
        [-8, 0, 0, 20, 17],
        [3, 2, 0, 19, 15],
        [10, 4, 1, 9, 10],
      ],
      deep,
      0,
      1,
      9,
    );
    const sprout = (h: number, w: number, i: number) => {
      const a = ((i % 3) - 1) * w * 0.35,
        sides = 5 + (i % 3);
      g.loft(
        [
          [-13, 0, 0, w * 0.61, w * 0.58],
          [0, 0, 0, w, w * 0.83],
          [h * 0.71, a, 0, w * 0.79, w * 0.67],
          [h * 0.83, a, w * 0.1, w * 0.63, w * 0.61],
          [h, a + w * 0.26, w * 0.21, 0.12, 0.12],
        ],
        i % 5 === 0 ? tip : i % 3 ? mid : deep,
        0,
        0.68 + 0.07 * (i % 5),
        sides,
      );
      g.loft(
        [
          [h * 0.24, w * 0.88, 0, 0.12, 0.08],
          [h * 0.57, w * 0.89 + a * 0.82, 0, 0.31, 0.27],
          [h * 0.75, w * 0.77 + a, 0, 0.08, 0.06],
        ],
        tip,
        0,
        1,
        5,
      );
    };
    sprout(count === 5 ? 48 : 39, 10, 2);
    for (let layer = 0; layer < 4; layer++)
      g.radial(
        count + 2 * layer,
        (i) => {
          const a = i * 7 + layer * 3 + count;
          const slope = layer === 3 ? 2.5 : 0.15 + layer * 0.39;
          g.turn([0, 9 + layer * 3, -layer * 2.6], 'x', -slope - (a % 5) * 0.058, () => {
            sprout(19 + ((a * 3) % 17) - layer * 4.5, 5.5 + (a % 4) - layer * 0.69, i + layer);
          });
        },
        layer * 0.39,
        'z',
      );
  });
  return g;
}

function container(name: string) {
  const g = new Yard();
  if (name === '遗迹容器') {
    shell(
      g,
      [
        [-16, 0, 0, 0.3, 0.3],
        [-4, 0, 0, 7, 7],
        [1, 0, 0, 7.5, 7.5],
        [7, 0, 0, 5, 5],
        [16, 0, 0, 0.3, 0.3],
      ],
      'glass',
      16,
      3,
      0.72,
    );
    g.radial(
      4,
      () => {
        shell(
          g,
          [
            [-18, 0, 2, 0.27, 0.2],
            [-11, 0, 6, 2.1, 2],
            [-1, 0, 10, 3.2, 2.1],
            [10, 0, 7, 2.4, 1.8],
            [18, 0, 3, 0.17, 0.32],
          ],
          'band',
          10,
          3,
        );
      },
      0,
      'z',
    );
    for (const z of [-5, 5]) torus(g, [0, 0, z], 6.57, 0.66, 0.52, 'flux', 20, 6);
    torus(g, origin, 10.7, 1.78, 1.38, 'coat', 24, 8);
    return g;
  }
  if (name === '数据容器') {
    shell(
      g,
      [
        [-14, 0, 0, 1, 1],
        [-8, 0, 0, 5, 5],
        [0, 0, 0, 6.8, 6.8],
        [8, 0, 0, 5, 5],
        [14, 0, 0, 1, 1],
      ],
      'glass',
      20,
      3,
      0.9,
    );
    for (const s of [-1, 1]) {
      g.turn(origin, 'y', s * 0.64, () => torus(g, origin, 11.7, 0.91, 1.16, 'coat', 28, 6));
      torus(g, [0, 0, 5 * s], 6.5, 0.49, 0.42, 'flux', 24, 6);
      g.lathe(
        [0, 0, 10 * s],
        [
          [-2, 4],
          [2, 4],
        ],
        'band',
        10,
      );
    }
    torus(g, origin, 7.4, 0.47, 0.9, 'flux', 24, 6);
    return g;
  }
  const sealed = name === '密封货箱',
    r = sealed ? 9 : 7.8,
    z = sealed ? 10 : 14;
  const stripes: Inlay[] = [-1, 1].map((side) => ({
    side,
    from: -z,
    to: z,
    angle: 0.1,
    width: 0.065,
    color: 'flux',
    rise: 0.18,
  }));
  shell(
    g,
    [
      [-z - 1, 0, 0, r * 0.77, r * 0.63],
      [-z, 0, 0, r, r * 0.83],
      [0, 0, 0, r * 1.06, r * 0.89],
      [z, 0, 0, r, r * 0.83],
      [z + 1, 0, 0, r * 0.77, r * 0.63],
    ],
    'coat',
    24,
    3,
    0.42,
    stripes,
  );
  for (const s of [-1, 1]) {
    const d = z * s * 0.68;
    shell(
      g,
      [
        [d - 1.7, 0, 0, r, r * 0.83],
        [d, 0, 0, r * 1.1, r * 0.95],
        [d + 1.7, 0, 0, r, r * 0.83],
      ],
      'band',
      24,
      2,
      0.42,
    );
    g.turn(origin, 'y', s > 0 ? 0 : Math.PI, () =>
      g.loft(
        [
          [z, 0, 0, r * 0.78, r * 0.68],
          [z + 1.96, 0, 0, r * 0.69, r * 0.55],
        ],
        dark,
        0.32,
      ),
    );
    torus(g, [0, 0, (z + 2) * s], r * 0.36, 0.51, 0.36, edge, 16, 6);
    g.box([0, 0, (z + 2.1) * s], [sealed ? 0.68 : 3.1, sealed ? 3.1 : 0.68, 0.31], 'flux');
  }
  if (sealed)
    shell(
      g,
      [
        [-0.91, 0, 0, r, r * 0.8],
        [0, 0, 0, r * 1.12, r * 0.96],
        [0.91, 0, 0, r, r * 0.8],
      ],
      'glass',
      24,
      2,
      0.43,
    );
  return g;
}

function wreck(name: string) {
  const g = new Yard(),
    grade = ['小', '中', '大', '旗舰'].indexOf(name.split('_')[1]);
  const w = 9 + grade * 2,
    cant = 0.28 + grade * 0.19;
  // Two separated hull fragments. The recessed broken ring, exposed frame and
  // sparse hot edges distinguish them from live ships at a distance.
  g.turn([0, 0, -5], 'x', -0.14, () => {
    shell(
      g,
      [
        [-37, 0, 0, 4, 4],
        [-31, 0, 1, w * 0.84, 7, 4],
        [-20, 0, 0, w, 10, 11, 4],
        [-9, 0, 0, w * 0.96, 9, 5, 1],
        [0, 0, 0, w, 8],
      ],
      steel,
      28,
      4,
      0.79,
    );
    for (const s of [-1, 1]) {
      const x = s * w * 0.62;
      g.lathe(
        [x, 0, -34],
        [
          [-4, 3.4],
          [-2, 4.6],
          [7, 4.1],
        ],
        dark,
        14,
      );
      torus(g, [x, 0, -38], 3.28, 0.37, 0.49, edge, 18);
      if (s > 0 || grade > 1)
        shell(
          g,
          [
            [-32, x, 1, 2.1, 1.8],
            [-22, x * 2, 4, 3.5, 5],
            [-12, x * 2.3, 5, 2.6, 4],
            [s * 5, x * 2, 4, 0.42, 0.57],
          ],
          dark,
          14,
          3,
        );
    }
    g.lathe(
      origin,
      [
        [0.08, 7],
        [0.4, 7],
      ],
      ink,
      20,
    );
    torus(g, [0, 0, 0.6], 6.1, 0.78, 1.2, dark, 28, 6, 0.3, 5.1);
    torus(g, [0, 0, 1.67], 5.9, 0.22, 0.25, 'flux', 18, 5, 1.12, 2.85);
    g.radial(
      6 + grade * 2,
      (i) => {
        const l = 3 + (((i + 3) * 5) % 9);
        g.beam([0, 6, 0], [i % 2, 6 + (i % 4), l], 0.74, 1.1, i % 3 ? dark : edge);
        if (i % 3 === 1) g.beam([i % 2, 6 + (i % 4), l], [i % 2, 6 + (i % 4), l + 0.45], 0.75, 1.06, 'flux');
      },
      0,
      'z',
    );
  });
  g.turn([4 + grade * 1.6, 4 - grade * 2, 11], 'y', cant, () => {
    shell(
      g,
      [
        [0, 0, 0, w * 0.73, 6],
        [8, 0, 0, w * 0.68, 6],
        [23, 0, 1, w * 0.44, 3.6],
        [37, 0, 0, 0.61, 0.37],
      ],
      'coat',
      22,
      4,
      0.82,
      [{ side: 1, angle: 0.53, endAngle: 0.28, from: 0, to: 30, width: 0.16, color: 'band' }],
    );
    torus(g, origin, 5.1, 0.82, 1.3, dark, 22, 6);
    if (grade >= 2) torus(g, [0, 0, 8], w * 0.82, 0.9, 1.1, edge, 22, 6, 0.7, 4.68);
  });
  for (let i = 0; i < 4 + grade * 3; i++) {
    const x = (i % 2 ? 1 : -1) * (10 + ((i * 7) % 18)),
      y = ((i * 13) % 23) - 10,
      z = ((i * 5) % 19) - 8;
    g.turn([x, y, z], 'x', i * 1.6, () =>
      g.loft(
        [
          [-2, 0, 0, 0.27, 0.24],
          [0, 0.5, 0, 1.87, 0.64],
          [2 + (i % 4), 1, 0, 0.3, 0.2],
        ],
        i % 4 === 0 ? edge : dark,
        0.46,
      ),
    );
  }
  return g;
}

/** Abstract comet used as the in-flight visual, tinted by the emitter faction. */
function pulse() {
  const g = new Yard();
  shell(
    g,
    [
      [-18, 0, 0, 0.13, 0.14],
      [-9, 0, 0, 1.6, 1.6],
      [3, 0, 0, 3.3, 3.3],
      [10, 0, 0, 2.9, 2.9],
      [14, 0, 0, 0.42, 0.42],
    ],
    'flux',
    18,
    4,
    1,
  );
  g.radial(
    3,
    () => {
      shell(
        g,
        [
          [-14, 0, 1.8, 0.09, 0.1],
          [-4, 0, 3.1, 0.99, 0.6],
          [5, 0, 3.4, 1.36, 0.7],
          [13, 0, 1.46, 0.22, 0.27],
        ],
        'coat',
        12,
        3,
        0.86,
      );
    },
    0.38,
    'z',
  );
  torus(g, [0, 0, -2], 3.96, 0.44, 0.86, 'band', 20, 6);
  g.nozzle([0, 0, -18]);
  return g;
}

export function objectDesign(name: string): (() => Yard) | undefined {
  if (name.startsWith('小行星_')) return () => asteroid(name);
  if (Object.hasOwn(crystals, name)) return () => ice(name);
  if (['遗迹容器', '数据容器', '密封货箱', '货柜'].includes(name)) return () => container(name);
  if (name.startsWith('舰船残骸_')) return () => wreck(name);
  if (name === '导弹') return pulse;
}
