import { Yard, dark, ink, origin, steel, TAU, type Finish } from './mesh';
import { shell, torus, type Profile } from './skin';
import { codeOf } from './ships';

const sides = [-1, 1];
/** Towers and orbital districts use local +Z as their vertical axis. */
function spindle(g: Yard, profile: [number, number][], material: Finish, n = 36, steps = 3) {
  shell(
    g,
    profile.map(([z, r]) => [z, 0, 0, r, r]),
    material,
    n,
    steps,
    1,
  );
}
function district(g: Yard, r: number, z: number, w: number, h: number, sectors: number, depth = 1) {
  torus(g, [0, 0, z], r, w, h, 'coat', sectors * 5, 12);
  torus(g, [0, 0, z], r + w * 0.97, w * 0.086, h * 0.38, 'glass', sectors * 5);
  torus(g, [0, 0, z + h * 0.58], r + w * 0.8, w * 0.067, h * 0.046, 'flux', sectors * 5, 5);
  torus(g, [0, 0, z - h * 0.74], r + w * 0.65, w * 0.09, h * 0.12, 'band', sectors * 5, 6);
  if (depth > 0)
    g.radial(
      sectors,
      (i) => {
        const d = TAU / sectors;
        // Discontinuous habitation strips, narrow lit windows behind a continuous fascia.
        g.arc([0, 0, z - h * 0.14], r + w * 1.06, 0.12, h * 0.095, i % 4 ? 'lamp' : 'flux', 4, 0.02, d * 0.64);
        if (depth === 2) {
          for (let k = 0; k < 5; k++)
            g.arc([0, 0, z + 0.19 * h], r + w * 1.054, 0.13, h * 0.08, 'lamp', 1, (k * d) / 5, d * 0.13);
          torus(g, [0, 0, z + h * 0.93], r - 0.13 * w, w * 0.25, h * 0.2, i % 5 ? 'coat' : 'band', 6, 6, d * 0.07, d * 0.8);
        }
      },
      0,
      'z',
    );
}

/** Flared, inset docking mouth. The black throat and perspective guide lights
 * read as hangar openings from the normal orbital camera distance. */
function pier(g: Yard, r: number, z: number, k: number) {
  g.turn([0, r, z], 'x', -Math.PI / 2, () => {
    shell(
      g,
      [
        [-11 * k, 0, 0, 2 * k, 1.9 * k],
        [-4 * k, 0, 0, 6.1 * k, 3.4 * k],
        [1 * k, 0, 0, 6.7 * k, 3.2 * k],
        [4 * k, 0, 0, 5.9 * k, 2.68 * k],
      ],
      'coat',
      20,
      2,
      0.63,
    );
    g.loft(
      [
        [4.01 * k, 0, 0, 5.41 * k, 2.31 * k],
        [4.16 * k, 0, 0, 5.21 * k, 2.16 * k],
      ],
      ink,
      0.34,
    );
    g.box([0, 1.72 * k, 4.19 * k], [8.2 * k, 0.22 * k, 0.14 * k], 'flux');
    for (const s of sides) {
      g.box([s * 4.74 * k, 0, 4.19 * k], [0.21 * k, 2.36 * k, 0.14 * k], 'lamp');
      g.beam([s * 4 * k, -2 * k, 4 * k], [s * 2.8 * k, -2 * k, 9 * k], 0.55 * k, 0.34 * k, 'band');
    }
    g.loft(
      [
        [3 * k, 0, -2.3 * k, 4.9 * k, 0.35 * k],
        [9 * k, 0, -2.3 * k, 3.46 * k, 0.16 * k],
      ],
      steel,
      0.28,
    );
  });
}

function city(name: string) {
  const g = new Yard(),
    trade = name === '万象港中枢站',
    fort = /玄穹|边境|无旗/.test(name);
  const petals = /奥瑟里亚|曜光/.test(name),
    machine = name === '诺摩斯空间站';
  const small = /小型|独立|边境|外关/.test(name);
  const large = name === '大型空间站',
    living = name === '奥瑟里亚空间站';
  const anchors = trade ? 8 : large ? 7 : fort ? 6 : living ? 5 : petals ? 3 : machine ? 4 : small ? 4 : 5;
  const high = trade ? 44 : petals ? 53 : fort ? 30 : 39;
  g.turn(origin, 'x', -Math.PI / 2, () => {
    spindle(
      g,
      [
        [-42, 0.42],
        [-36, 2.6],
        [-29, 4],
        [-15, 5.9],
        [-7, 11],
        [1, 13],
        [9, 8.6],
        [15, 5],
        [high * 0.78, 3],
        [high, 1.25],
        [high + 4, 0.19],
      ],
      'coat',
      44,
    );
    for (const [z, r] of [
      [-32, 3.19],
      [-28, 4.3],
      [-13, 7.4],
      [10, 8.3],
      [17, 5],
      [high * 0.72, 3.68],
    ]) {
      torus(g, [0, 0, z], r, 0.49, 0.86, 'band', 36);
      torus(g, [0, 0, z + 0.94], r, 0.23, 0.16, 'flux', 36, 5);
    }
    district(g, 37, 0, 5.6, small ? 3.6 : 5, anchors * 4, small ? 1 : 2);
    district(g, 12, 3, 4.6, 3.5, 16, 1);
    if (!small) district(g, trade ? 27 : 21, -14, 3.3, 2.7, 18, 1);
    if (trade || machine || large) district(g, 25, 16, 3.6, 2.1, 20, 1);
    if (fort) district(g, 34, -8, 4.8, 2.4, 18, 1);
    if (trade) torus(g, [0, 0, 3], 49, 0.39, 0.53, 'band', 96);
    if (living) {
      g.radial(
        5,
        () =>
          shell(
            g,
            [
              [-26, 0, 4, 2, 1],
              [-9, -9, 20, 3, 2.4],
              [0, -6, 32, 3, 4],
              [18, 0, 24, 3, 5],
              [43, 7, 13, 1.4, 2],
              [55, 8, 7, 0.14, 0.3],
            ],
            'band',
            14,
            4,
            0.91,
          ),
        0,
        'z',
      );
    }
    g.radial(
      anchors,
      (i) => {
        const towerH = high * (petals ? 0.91 : machine ? 0.72 : fort ? 0.52 : trade ? 0.65 : 0.48);
        const y = petals ? 23 : 34;
        shell(
          g,
          [
            [-19, 0, 8, 0.41, 1],
            [-12, 0, 16, 3, 4],
            [-5, 0, 27, 3.6, 5.1],
            [0, 0, 36, 4.5, 4],
            [6, 0, 36, 4.5, 3.4],
            [towerH * 0.84, 0, y, 1.4, 1.7],
            [towerH, 0, y - 1, 0.19, 0.34],
          ],
          'coat',
          14,
          3,
          0.77,
          [{ side: 1, angle: 1.56, from: 2, to: towerH, width: 0.12, color: 'flux', rise: 0.18 }],
        );
        g.turn([0, 0, 0], 'x', -Math.PI / 2, () => {
          shell(
            g,
            [
              [5, 0, -1, 3, 2],
              [13, 0, -1, 5, 3],
              [24, 0, -2, 2.8, 1.8],
              [36, 0, 0, 4, 3],
            ],
            steel,
            14,
            2,
            0.7,
          );
          for (const s of sides) g.beam([s * 2.9, -2, 12], [s * 2, -2, 35], 0.3, 0.38, 'flux');
        });
        if (!small) {
          shell(
            g,
            [
              [1, 0, 35, 1.12, 1.27],
              [11, 0, 31, 1.64, 1.9],
              [16, 0, 25, 1.66, 1.93],
              [high * 0.43 + 4, 0, 14, 1.4, 3],
              [high * 0.51 + 5, 0, 3, 1, 3],
            ],
            'band',
            10,
            3,
            0.92,
          );
          g.beam([0, 26, -14], [0, 36, -2], 2.4, 1.8, steel, 0.3);
        }
        if (!machine || i % 2 === 0) pier(g, 41, 0, trade ? 1.18 : 0.91);
        if (petals || machine) {
          const a = petals ? -0.68 : -0.17;
          g.turn([0, 22, 2], 'x', a, () => torus(g, origin, 16, 1.3, 0.96, 'band', 44, 6));
        }
      },
      0,
      'z',
    );
    // Central skyline and thin, tapering antenna spires.
    g.radial(
      anchors * 2,
      (i) => {
        const y = 8 + (i % 2) * 3,
          H = 11 + (((i + 2) * 11) % 17);
        shell(
          g,
          [
            [4, 0, y, 1.8, 2],
            [9, 0, y, 1.7, 1.7],
            [H, 0, y - 0.8, 0.54, 0.6],
            [H + 3, 0, y - 1, 0.12, 0.14],
          ],
          i % 2 ? 'coat' : steel,
          10,
          2,
          0.72,
        );
        g.lathe(
          [0, y - 1, H + 3],
          [
            [0, 0.16],
            [0.46, 0.14],
          ],
          'lamp',
          6,
        );
      },
      0.21,
      'z',
    );
  });
  return g;
}

function gate(name: string) {
  const g = new Yard(),
    bridge = name === '跳跃桥',
    live = name.includes('激活');
  const n = bridge ? 3 : 6;
  torus(g, origin, 31, 3, 4.6, steel, 80, 12);
  torus(g, origin, 28, 1.24, 2.32, 'glass', 80, 8);
  for (const s of sides) {
    torus(g, [0, 0, s * 3], 28.8, 0.46, 0.42, 'flux', 80, 6);
    torus(g, [0, 0, s * 2.8], 34, 0.84, 0.64, 'band', 80, 6);
  }
  g.radial(
    n,
    () => {
      const span = TAU / n;
      torus(g, origin, 35, 4.6, 6.1, 'coat', 12, 10, 0.05, span - 0.1);
      torus(g, [0, 0, 4.4], 38, 1, 0.92, 'band', 12, 6, 0.11, span - 0.23);
      torus(g, [0, 0, 5.8], 35, 0.35, 0.5, 'flux', 12, 6, 0.12, span - 0.24);
      shell(
        g,
        [
          [-23, 0, 30, 0.32, 0.24],
          [-12, 0, 32, 3.09, 3.4],
          [0, 0, 36, 4.1, 8.4],
          [7, 0, 37, 4.3, 7.1],
          [18, 0, 36, 2.46, 3.4],
          [29, 0, 31, 0.17, 0.42],
        ],
        'coat',
        18,
        3,
        0.78,
        [{ side: 1, from: -19, to: 24, angle: 1.57, width: 0.21, color: 'band', rise: 0.18 }],
      );
      g.beam([0, 29, -9], [0, 28.6, 14], 1.1, 0.57, 'flux');
    },
    0,
    'z',
  );
  if (live) for (let j = 0; j < 4; j++) torus(g, [0, 0, 2 * j - 3], 26 - j * 1.6, 0.17, 0.32, 'flux', 64, 5);
  if (bridge) torus(g, [0, 0, -17], 31, 1.9, 2.6, 'coat', 64);
  return g;
}

function dock(compact: boolean) {
  const g = new Yard(),
    n = compact ? 3 : 7;
  // A suspended cradle with an open upper cutaway, not a stack of cuboid frames.
  for (const s of sides) {
    shell(
      g,
      [
        [-52, s * 14, -10, 0.4, 0.5],
        [-42, s * 17, -11, 3, 3],
        [0, s * 19, -13, 3.1, 4.3],
        [38, s * 17, -10, 3.6, 3.1],
        [52, s * 14, -8, 0.16, 0.34],
      ],
      'coat',
      compact ? 10 : 18,
      compact ? 2 : 4,
      0.75,
    );
    g.beam([s * 12, -13, -45], [s * 12, -13, 45], 1.8, 1.3, 'band', 0.38);
    g.beam([s * 12, -12, -45], [s * 12, -12, 45], 0.48, 0.38, 'flux');
  }
  for (let j = 0; j < n; j++) {
    const z = (j / (n - 1) - 0.5) * 78,
      r = 20.3 + Math.sin((j * Math.PI) / (n - 1)) * 3.1;
    const a = 2.19 + (j % 2) * 0.25,
      b = TAU + Math.PI - 2 * a;
    torus(g, [0, 0, z], r, 2.44, 2.2, 'coat', compact ? 15 : 36, compact ? 6 : 10, a, b);
    torus(g, [0, 0, z], r - 2.37, 0.46, 0.72, 'flux', compact ? 15 : 36, 5, a, b);
    for (const s of sides) {
      g.box([s * (r - 2), -4, z], [5, 4, 5.9], 'band', 0.44);
      if (!compact) {
        g.box([s * (r - 2), -4, z], [5.6, 1.08, 4.7], ink, 0.36);
        for (let i = -1; i <= 1; i++) g.box([s * (r + 0.89), -4, z + i], [0.22, 0.34, 0.68], 'lamp');
      }
    }
  }
  return g;
}

function installation(name: string) {
  const g = new Yard(),
    mining = name === '采矿设施',
    comm = name === '监听站',
    beacon = name.includes('信标');
  const core = /势力|占领|护盾|锚定/.test(name),
    compact = name.startsWith('营垒') || name === '信号点信标';
  const n = mining ? 4 : name === '势力核心' ? 6 : name === '占领装置' ? 3 : core ? 5 : comm || beacon ? 3 : 4,
    rad = compact ? 14 : 28;
  g.turn(origin, 'x', -Math.PI / 2, () => {
    spindle(
      g,
      [
        [-45, 0.38],
        [-37, 3],
        [-23, 6],
        [-9, 9],
        [0, 12],
        [7, 9],
        [15, 6],
        [28, 3.6],
        [41, 0.54],
      ],
      'coat',
      rad,
      compact ? 1 : 3,
    );
    torus(g, origin, 12, 1.8, 1.8, 'band', rad, 6);
    torus(g, [0, 0, 2.3], 11.87, 0.37, 0.53, 'flux', rad, 5);
    if (!compact) district(g, 14, -9, 5, 3.7, 12, 1);
    if (core) {
      g.turn([0, 0, 25], 'x', Math.PI / 2, () => {
        torus(g, origin, 17, 1.67, 1.3, 'band', rad, 6);
        torus(g, origin, 14.8, 0.42, 0.5, 'flux', rad, 5);
      });
      g.turn([0, 0, 25], 'y', Math.PI / 2, () => torus(g, origin, 11, 1.5, 1, 'coat', rad, 6));
      if (name === '行星护盾发生器') torus(g, [0, 0, 22], 23, 1.1, 0.7, 'flux', 40, 6);
      if (name === '势力核心') district(g, 23, 8, 3, 2.3, 12, 1);
    }
    if (beacon) {
      for (let i = 0; i < 3; i++) torus(g, [0, 0, 22 + i * 5], 13 - i * 3, 0.62, 0.51, i % 2 ? 'coat' : 'flux', rad, 6);
    }
    if (comm) {
      spindle(
        g,
        [
          [14, 5],
          [18, 12],
          [25, 22],
        ],
        steel,
        rad,
        2,
      );
      torus(g, [0, 0, 25], 22, 0.9, 0.81, 'flux', rad, 5);
      spindle(
        g,
        [
          [25.05, 21],
          [25.2, 0.2],
        ],
        'glass',
        rad,
        1,
      );
      spindle(
        g,
        [
          [25, 2.5],
          [47, 0.62],
          [49, 0.33],
        ],
        'band',
        rad,
        2,
      );
    }
    g.radial(
      n,
      () => {
        const r = mining ? 23 : core ? 19 : comm || beacon ? 14 : 15 + (codeOf(name) % 7);
        const peak = mining ? -50 : comm || beacon ? 16 : core ? 29 : 39;
        const path: Profile[] = [
          [-32, 0, 5, 1.1, 1.2],
          [-12, 0, r * 0.71, 4.6, 5.5],
          [0, 0, r, 4.3, 5.6],
          [11, 0, r + 2, 3.4, 3.6],
          [Math.max(15, Math.abs(peak)), 0, r * 0.88, 0.38, 0.6],
        ];
        if (mining) g.turn(origin, 'x', Math.PI, () => shell(g, path, 'band', 14, 3));
        else shell(g, path, 'coat', compact ? 8 : 12, compact ? 2 : 3);
        g.beam([0, 5, -8], [0, r, -1], 2.6, 2.9, steel, 0.25);
        g.beam([0, 6, 9], [0, r, 1], 1.7, 1.7, 'band', 0.4);
        if (!compact) {
          g.lathe(
            [0, r + 2, 1],
            [
              [-5, 2.7],
              [2, 3.1],
              [5, 2.6],
            ],
            dark,
            12,
          );
          torus(g, [0, r + 2, 4.5], 2.76, 0.4, 0.39, 'flux', 14, 6);
        }
      },
      0,
      'z',
    );
  });
  return g;
}

function nest(name: string) {
  const g = new Yard(true),
    tier = Number(name.match(/\d/)?.[0] ?? 6);
  g.turn(origin, 'x', -Math.PI / 2, () => {
    spindle(
      g,
      [
        [-30, 0.4],
        [-16, 8],
        [-5, 14],
        [0, 16],
        [11, 12],
        [27, 0.53],
      ],
      'coat',
      24,
      4,
    );
    g.radial(
      tier + 3,
      (i) => {
        const r = 20 + (i % 3) * 3;
        shell(
          g,
          [
            [-39, 0, 11, 0.21, 0.23],
            [-20, 5, r - 4, 3, 5],
            [0, 0, r, 5.7, 6.2],
            [14, -5, r - 3, 4, 4],
            [29, -8, 12, 2.8, 2],
            [42, -7, 5, 0.13, 0.22],
          ],
          'band',
          14,
          4,
          0.9,
          [{ side: 1, angle: 0.45, from: -27, to: 28, width: 0.11, color: 'flux', rise: 0.2 }],
        );
        g.beam([0, 6, 0], [0, r, 0], 4, 4, 'coat', 0.47);
      },
      0,
      'z',
    );
    torus(g, origin, 20, 2.1, 2.1, 'coat', 48);
  });
  return g;
}
function orbitalRuin(hub: boolean) {
  const g = new Yard();
  g.turn(origin, 'x', hub ? -0.95 : -1.28, () => {
    const r = hub ? 31 : 79,
      start = hub ? 0.68 : 0.98,
      length = hub ? 4.84 : 1.28;
    for (let i = 0; i < 3; i++) {
      const d = length * (1 - i * 0.038);
      torus(g, [0, 0, 4 * i - 3], r + i * 2, 3.4, 2.5, i === 1 ? dark : steel, 48, 10, start, d);
    }
    for (let i = 0; i < 17; i++) {
      const q = start + (i * length) / 17;
      torus(g, [0, 0, 2], r + 5, 2.2, 3.5, i % 4 ? 'coat' : 'band', 6, 8, q, length / 20);
      if (i % 3 === 0) g.arc([0, 0, 3], r + 7.1, 0.42, 0.42, 'lamp', 3, q, length / 30);
      if (i % 2)
        g.turn(origin, 'z', q - Math.PI / 2, () =>
          shell(
            g,
            [
              [-11, 0, r, 0.3, 0.2],
              [1, 0, r + 2, 2.8, 3],
              [9 + (i % 5), -2, r, 1.3, 0.9],
            ],
            steel,
            8,
            2,
          ),
        );
    }
    if (hub) {
      spindle(
        g,
        [
          [-19, 2],
          [-8, 7],
          [0, 8],
          [12, 5],
          [18, 1],
        ],
        dark,
      );
      for (const a of [1.4, 3, 4.5]) g.beam(origin, [r * Math.cos(a), r * Math.sin(a), 0], 3, 4, steel, 0.28);
    }
  });
  return g;
}
export function structure(name: string): (() => Yard) | undefined {
  if (name === '中枢残骸' || name === '环星巨城残段') return () => orbitalRuin(name === '中枢残骸');
  if (/空间站|万象港中枢站|万象外关站|无旗者据点|边境据点/.test(name)) return () => city(name);
  if (/星门|跳跃桥/.test(name)) return () => gate(name);
  if (/船坞|维修平台/.test(name)) return () => dock(name !== '超级船坞');
  if (/荒巢|荒潮之心/.test(name)) return () => nest(name);
  if (/设施|监听|信标|炮台|防御塔|势力核心|护盾发生器|占领装置|锚定塔/.test(name)) return () => installation(name);
}
