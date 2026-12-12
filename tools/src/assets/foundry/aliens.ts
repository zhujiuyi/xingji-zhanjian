import { dark, origin, steel, Yard } from './mesh';
import { shell, torus, type Profile } from './skin';
import { codeOf, type Hull } from './ships';

/** Axially symmetrical resonator. Continuous vanes curl around a dark central shaft. */
export function lattice(h: Hull) {
  const g = new Yard(),
    seed = codeOf(h.name);
  const hive = h.route === 'zhixie',
    large = h.length > 450;
  const n = hive ? 3 + (seed % 2) : 2 + (seed % 3),
    r = 12 + (seed % 5);
  shell(
    g,
    [
      [-43, 0, 0, 2, 2],
      [-35, 0, 0, 6, 6],
      [-12, 0, 0, 5, 5],
      [11, 0, 0, 4, 4],
      [31, 0, 0, 0.36, 0.36],
    ],
    dark,
    18,
    4,
    0.76,
  );
  for (const z of [-33, -26, -8, 2, 13, 23]) torus(g, [0, 0, z], z < 10 ? 5.7 : 3.95, 0.69, 0.42, 'flux', 20, 5);
  g.lathe(
    origin,
    [
      [-44, 2],
      [-43, 3],
    ],
    'flux',
    10,
  );
  g.nozzle([0, 0, -44]);
  g.radial(
    n,
    (i) => {
      const scale = hive ? 1.43 : 1.15;
      const x = hive ? 6 : 1,
        reach = 39 + (i % 2) * 7 + (seed % 7);
      shell(
        g,
        [
          [-41, -x, r, 2.5, 2.6],
          [-30, -x, r + 3, 4, 4.7],
          [-4, 0, r * scale + 3, 6.8, 6],
          [14, x, r * scale, 5.1, 4.8],
          [reach - 12, x, r * 0.87, 2.58, 2],
          [reach, x * 0.5, r * 0.62, 0.15, 0.23],
        ],
        'coat',
        18,
        4,
        0.69,
        [-1, 1].flatMap((side) => [
          { side, angle: 1.27, endAngle: 0.55, from: -36, to: reach - 4, width: 0.12, color: 'flux' },
          { side, angle: 0.44, endAngle: 0.1, from: -40, to: reach - 10, width: 0.34, color: 'band' },
        ]),
      );
      shell(
        g,
        [
          [-33, 0, 3, 1.2, 1.5],
          [-25, -x * 0.5, r * 0.65, 2.6, r * 0.6],
          [-12, 0, r * 0.7, 2, r * 0.72],
          [13, x, r, 1.1, 1],
        ],
        steel,
        12,
        3,
        0.74,
      );
      g.lathe(
        [-x, r, 0],
        [
          [-41.3, 1.4],
          [-41, 1.9],
        ],
        'flux',
        10,
      );
      g.nozzle([-x, r, -41.3]);
    },
    n === 2 ? Math.PI / 2 : 0,
    'z',
  );
  const rings = large ? 3 : hive ? 2 : 1;
  for (let j = 0; j < rings; j++) {
    const z = -23 + j * 13;
    torus(g, [0, 0, z], r + 2, 1.67, 2.1, steel, 36, 8);
    torus(g, [0, 0, z + 1.97], r + 2, 0.53, 0.35, 'flux', 36, 6);
  }
  return g;
}

/** Deep-sea silhouettes with overlapping carapace, two swept fins and nested luminous ribs. */
export function mantle(h: Hull) {
  const g = new Yard(true),
    seed = codeOf(h.name);
  const brood = h.route === 'chongqun' || /母|巢|孢/.test(h.name),
    r = (brood ? 14 : 10) + (seed % 4);
  const back = brood ? -23 : -16;
  const spine: Profile[] = [
    [-40, 0, 1, 2, 2],
    [back, 0, 1, r * 0.74, r * 0.59],
    [-2, 0, 2, r, r * 0.74],
    [15, 0, 1, r * 0.82, r * 0.53],
    [33, 0, -2, r * 0.36, r * 0.27],
    [43, 0, -5, 0.3, 0.6],
  ];
  shell(g, spine, 0x271933, 24, 4);
  shell(
    g,
    spine.map(([z, x, y, w, d]) => [z, x, y + d * 0.53, w * 1.04, d * 0.65]),
    'coat',
    24,
    4,
  );
  const count = h.length > 500 ? 11 : 7;
  for (const s of [-1, 1]) {
    for (let j = 0; j < count; j++) {
      const t = j / count,
        z = -23 + 49 * t;
      const w = r * (0.65 + 0.36 * Math.sin(t * 3.8));
      const sweep = (brood ? 15 : 11) * (1.16 - t * 0.58);
      shell(
        g,
        [
          [z - sweep, s * (w + 6), -6 - t * 3, 0.18, 0.21],
          [z - sweep * 0.5, s * (w + 3), -1, 2.2, 2.5],
          [z, s * w, 3, 3.1, 4.3],
          [z + 4, s * (w * 0.53), 6, 1.48, 2],
        ],
        j % 3 === 0 ? 'band' : 'coat',
        10,
        3,
      );
      shell(
        g,
        [
          [z - sweep * 0.92, s * (w + 5.9), -5 - t * 3, 0.14, 0.13],
          [z - sweep * 0.44, s * (w + 5), 0, 0.49, 0.64],
          [z, s * (w + 2.64), 4, 0.24, 0.3],
        ],
        'flux',
        8,
        2,
      );
    }
    const reach = brood ? 28 : 36,
      wing = seed % 16;
    shell(
      g,
      [
        [-39 + wing, s * reach, -4, 0.25, 0.23],
        [-19 + wing, s * reach * 0.79, 4, 4.2, 1.3],
        [1, s * r, 4, 7, 2.8],
        [22, s * r * 0.59, 1, 2.1, 1.8],
        [34, s * 4, -1, 0.48, 0.38],
      ],
      'band',
      14,
      3,
    );
    for (let j = 0; j < (brood ? 4 : 2); j++) {
      const y = j * 2 - 4,
        x = r - j * 2;
      shell(
        g,
        [
          [-53 + j * 3, s * (x + 4), y - 7, 0.12, 0.11],
          [-42, s * (x - 1), y - 4, 0.69, 0.34],
          [-29, s * x, y, 1.1, 1.5],
          [-16, s * x * 0.6, 0, 2, 2],
        ],
        j % 2 ? 'flux' : 'coat',
        10,
        3,
      );
    }
    shell(
      g,
      [
        [4, s * 8, -1, 3.4, 4.7],
        [19, s * 13, -5, 3, 3],
        [36, s * 11, -6, 1.8, 2.1],
        [46 + (seed % 9), s * 4, -5, 0.14, 0.28],
      ],
      'coat',
      14,
      3,
    );
    for (let j = 0; j < 5; j++)
      g.lathe(
        [s * (12.1 - j * 0.47), -4, 26 + j * 2],
        [
          [-0.6, 0.32],
          [0, 0.8],
          [0.65, 0.31],
        ],
        'flux',
        6,
      );
    g.nozzle([s * r, -3, -35]);
  }
  return g;
}
