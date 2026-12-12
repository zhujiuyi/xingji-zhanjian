import { Yard, dark, ink, edge, type V } from './mesh';
import { shell, torus, type Inlay, type Profile } from './skin';

export interface Hull {
  name: string;
  role: string;
  route?: string;
  length: number;
  faction?: string;
}
const sides = [-1, 1];
export const codeOf = (s: string) => [...s].reduce((k, c) => (Math.imul(k, 31) + c.charCodeAt(0)) >>> 0, 0);

/** Individually dimensioned keels. Each entry sets bow length, maximum beam / 2,
 * side pod lead, wing reach, wing sweep and sheer (vertical rise at the bow). */
const plans: Record<string, number[]> = {
  启程: [39, 10, 7, 20, -27, 1],
  梭镖: [52, 8, 19, 26, -30, -2],
  钩索: [56, 6, 33, 22, 14, -2],
  迷针: [48, 7, 4, 30, -1, 2],
  暗烛: [46, 10, -2, 32, -37, -3],
  罗盘: [43, 7, 26, 18, 1, 3],
  斧钺: [51, 7, 21, 22, -19, 0],
  逐锋: [65, 6.5, 32, 23, -32, 2],
  截潮: [47, 8, 39, 32, 18, -2],
  贯星: [73, 8, 46, 29, -21, 1],
  天衡: [61, 11, 32, 35, -29, 3],
  驿舟: [44, 8, 20, 20, -14, 2],
  '驿舟·行川': [54, 7, 18, 21, -21, -2],
  '驿舟·巡渡': [52, 10, 16, 23, 10, 3],
  '驿舟·星桥': [60, 11, 22, 26, -20, 0],
  '驿舟·长河': [70, 12, 29, 29, 16, 5],
  罗网: [41, 9, 6, 26, 3, 2],
  号角: [49, 8, 22, 19, -14, 1],
  长戟: [54, 8, 26, 21, -25, 0],
  回春: [36, 10, 34, 28, 9, 4],
  蔽日: [46, 9, 16, 31, -2, 2],
  锁链: [40, 12, 29, 24, 16, 0],
  无影: [54, 10, 13, 28, -37, -1],
  冲车: [47, 13, 34, 19, 10, 1],
  巨弩: [56, 8, 39, 18, -21, 0],
  帅旗: [45, 11, 16, 23, -24, 2],
  砥柱: [50, 13, 27, 24, -13, 1],
  楼船: [48, 12, 39, 23, 1, 0],
  霹雳: [45, 10, 40, 18, 8, 1],
  巨鲲: [53, 13, 34, 25, 8, -1],
  开天: [56, 9, 49, 19, -5, 1],
  掘蚁: [28, 10, 1, 22, -8, 1],
  拾雾: [32, 9, 1, 20, -14, 3],
  拾荒: [22, 9, 6, 19, -25, -1],
  深犁: [30, 13, 1, 21, -14, 1],
  岩犀: [37, 15, 1, 24, -6, -1],
  冰犀: [32, 15, 1, 24, -7, 1],
  凿冰: [21, 12, 6, 22, -9, 3],
  矿城: [34, 16, 12, 26, -7, 5],
  驮兽: [46, 9, 14, 22, -19, 2],
  夜渡: [51, 9, 28, 18, -11, -1],
  铁驮: [44, 12, 25, 25, -28, 4],
  巨舶: [51, 9, 25, 19, -24, 0],
  远渡: [48, 10, 11, 19, -12, 1],
};

function engine(g: Yard, x: number, y: number, z: number, r: number, n = 24) {
  const p: V = [x, y, z];
  shell(
    g,
    [
      [z, x, y, r * 0.87, r * 0.87],
      [z + r * 0.32, x, y, r, r],
      [z + r * 1.6, x, y, r * 0.98, r * 0.98],
    ],
    dark,
    n,
    2,
    1,
  );
  torus(g, p, r * 0.81, r * 0.095, r * 0.15, edge, n, 6);
  torus(g, [x, y, z - 0.05 * r], r * 0.59, 0.073 * r, 0.05 * r, 'flux', n, 6);
  g.lathe(
    p,
    [
      [-r * 0.085, r * 0.3],
      [0, r * 0.46],
    ],
    'flux',
    n,
  );
  g.nozzle([x, y, z - 0.08 * r]);
}

/** Capital hulls carry a continuous observation gallery and split forward spars.
 * Portholes sit along the recessed glass blister to convey scale without plate seams. */
function citadel(g: Yard, s: number, w: number, a: number, bow: number, cap: boolean) {
  const u = w + 4;
  shell(
    g,
    [
      [-39, s * w, 0, 1.6, 2],
      [-27, s * u, 0, 4.1, 6.2],
      [-6, s * (u + 1), 0, 5, 6.9],
      [18, s * u, 0, 4.8, 5.7],
      [bow * 0.81, s * (u - 1), 1, 3.78, 3.9],
      [bow + 4, s * (u - 3), 1, 2.47, 2.92],
      [bow + 7, s * (u - 3.6), 1, 0.17, 0.28],
    ],
    'coat',
    24,
    4,
    0.73,
    [
      { side: s, angle: 1.3, endAngle: 0.46, from: -34, to: bow + 3, width: 0.21, color: 'band' },
      { side: s, angle: 0.99, endAngle: 0.2, from: -35, to: bow + 4, width: 0.033, color: 'flux' },
    ],
  );
  shell(
    g,
    [
      [-29, s * (u + 2), 0, 0.2, 0.36],
      [-12, s * (u + 4), 0, 2.44, 2.24],
      [12, s * (u + 4), 0, 2.44, 2.24],
      [32, s * (u + 3), 0, 0.24, 0.38],
    ],
    'glass',
    16,
    4,
    0.71,
  );
  const count = cap ? 26 : 14;
  for (let i = 0; i < count; i++) {
    const z = -11 + (22 * i) / count;
    for (const k of [-1, 1])
      if ((i + k) % 5) g.box([s * (u + 6.41), k * 0.48, z], [0.19, 0.22, 10 / count], i % 7 ? 'lamp' : 'flux');
  }
  // A dorsal sail continuous with the upper shell, with a dark glass leading edge.
  shell(
    g,
    [
      [-37, s * w * 0.52, 2, 1, 1],
      [-28, s * w * 0.45, a * 0.91, 2.9, a * 0.73],
      [-20, s * w * 0.33, a * 1.45, 2.2, a * 0.83],
      [-13, s * w * 0.26, a * 1.17, 3, a * 0.63],
      [8, s * w * 0.3, a * 0.64, 1.7, 2],
    ],
    'coat',
    18,
    4,
    0.81,
    [
      { side: s, angle: 0.54, endAngle: 0.42, from: -31, to: 1, width: 0.29, color: 'glass' },
      { side: s, angle: 0.87, endAngle: 0.61, from: -30, to: 0, width: 0.058, color: 'flux', rise: 0.18 },
    ],
  );
}
function strakes(s: number, from: number, to: number, angle: number, stop: number): Inlay[] {
  return [
    { side: s, angle, endAngle: stop, from, to, width: 0.17, rise: 0.11, color: 'band' },
    {
      side: s,
      angle: angle - 0.23,
      endAngle: stop - 0.22,
      from: from + 1,
      to: to - 2,
      width: 0.032,
      rise: 0.13,
      color: 'flux',
    },
  ];
}

function miner(g: Yard, s: number, name: string, x: number) {
  const isIce = name.includes('冰'),
    long = name === '凿冰' && s === -1;
  const reach = long ? 57 : isIce ? 48 : name === '掘蚁' ? 41 : 38;
  const a = (x + 10) * s,
    b = (x * 0.72 + 3) * s;
  // Curved booms lead into inset collector apertures, all one continuous casting.
  shell(
    g,
    [
      [-25, x * s, 0, 3, 2],
      [-10, a * 0.86, 0, 6, 4.8],
      [1, a, -0.7, 4.9, 5.3],
      [14, a * 0.93, -2, 3.2, 4.3],
      [reach - 11, b, -3, 2.4, 2.6],
      [reach - 5, b, -3, 3.35, 3.35],
      [reach, b, -3, 2.67, 2.67],
    ],
    'coat',
    20,
    4,
    0.91,
    strakes(s, -10, reach - 4, 1.22, 0.39),
  );
  torus(g, [b, -3, reach], 2.45, 0.36, 0.33, 'band', 20, 6);
  g.lathe(
    [b, -3, reach],
    [
      [0.02, 2.16],
      [0.09, 2.06],
    ],
    ink,
    18,
  );
  torus(g, [b, -3, reach + 0.14], 1.46, 0.19, 0.17, 'flux', 18, 6);
  for (const t of [-1, 1]) {
    shell(
      g,
      [
        [reach - 8, b, -3 + t * 2, 0.9, 0.67],
        [reach - 2, b, -3 + t * 3.56, 1.32, 0.87],
        [reach + 3, b, -3 + t * 3, 1.06, 0.63],
        [reach + 6, b, -3 + t * 2.15, 0.13, 0.16],
      ],
      'band',
      10,
      3,
    );
  }
  if (isIce)
    shell(
      g,
      [
        [reach, b, -3, 1.57, 1.57],
        [reach + 6, b, -3, 0.85, 0.85],
        [reach + 10, b, -3, 0.05, 0.05],
      ],
      edge,
      10,
      2,
    );
}

function liner(g: Yard, s: number, x: number, carrier: boolean, large: boolean) {
  const c = s * (x + 3),
    r = carrier ? 5 : 7.4;
  shell(
    g,
    [
      [-36, c, 0, 3, 4],
      [-25, c, 0, r, 7.1],
      [-12, c, 0.3, r, 7.6],
      [19, c, 0.3, r, 7.6],
      [31, c, 0, r * 0.88, 6],
      [38, c, -1, 0.5, 1],
    ],
    'coat',
    24,
    4,
    0.66,
    [
      { side: s, from: -28, to: 33, angle: 0, width: 0.53, color: 'glass', rise: 0.18 },
      { side: s, from: -32, to: 29, angle: 0.58, width: 0.045, color: 'flux', rise: 0.19 },
      { side: s, from: -34, to: 36, angle: 1.05, endAngle: 0.7, width: 0.15, color: 'band', rise: 0.22 },
    ],
  );
  // Light slits sit in the dark hangar recess instead of an exposed stack of crates.
  const count = large ? 16 : 8;
  for (let i = 0; i < count; i++) {
    const z = -12 + (i * 30) / count;
    g.box([c + s * (r + 0.13), 0.4, z], [0.14, carrier ? 1.45 : 0.58, carrier ? 0.34 : 0.25], i % 5 ? 'flux' : 'lamp');
  }
}

export function ship(h: Hull) {
  const { name, role, length, route, faction } = h;
  const seed = codeOf(name),
    big = length >= 700,
    cap = length > 1400;
  const g = new Yard();
  if (role === 'capsule') {
    shell(
      g,
      [
        [-20, 0, 0, 6, 6],
        [-12, 0, 0, 12, 12],
        [5, 0, 0, 13, 13],
        [19, 0, 0, 7, 7],
        [22, 0, 0, 0.6, 0.6],
      ],
      'coat',
      24,
      4,
      1,
      sides.flatMap((s) => strakes(s, -18, 18, 0.36, 1.21)),
    );
    engine(g, 0, 0, -24, 6, 16);
    return g;
  }
  const mining = /^(掘蚁|岩犀|凿冰|拾雾|拾荒|冰犀|深犁|矿城)$/.test(name);
  const carrier = role === 'carrier' || role === 'supercarrier';
  const freight = carrier || ['freighter', 'industrial', 'transport'].includes(role);
  const thick = faction === 'xuanqiong' || /冲车|砥柱|岩犀|铁驮|开天/.test(name);
  const sleek = faction === 'yaoguang' || name==='逐锋' || name==='贯星',
    stealth = /暗烛|无影|夜渡/.test(name);
  const array = /迷针|罗盘|罗网|回春|蔽日|锁链|修补者|天衡/.test(name);
  const [bow, w, lead, reach, sweep, rise] = plans[name] ?? [
    42 + (seed % 14),
    (thick ? 11 : 7) + ((seed >> 3) & 3),
    8 + ((seed >> 6) & 31),
    (cap ? 17 : 23) + ((seed >> 11) & 7),
    route === 'xiangwei' ? 8 : -14 - ((seed >> 9) & 15),
    ((seed >> 5) & 3) - 1,
  ];
  const a = w * (stealth ? 0.36 : sleek ? 0.58 : thick ? 0.79 : 0.71);
  const tip = thick ? 0.56 : mining || freight ? 0.46 : sleek ? 0.09 : 0.17;
  const wing = mining || freight ? 6 : Math.max(8, reach - w) * (stealth ? 1.7 : array ? 1.24 : sleek ? 1.34 : 1);
  const f = stealth ? 1.8 : thick ? 3 : sleek ? 6 : 4;
  const sections: Profile[] = [
    [-43, 0, 0, w * 0.58, a * 0.74],
    [-38, 0, 0, w * 0.89, a * 0.95, 1],
    [-29, 0, 0, w, a * 1.02, wing * (sweep < -19 ? 1 : 0.58), f * 0.83],
    [-18, 0, 0.2, w * 1.08, a * 1.08, wing * (sweep < -19 ? 0.73 : 1), f],
    [-6, 0, 0.4, w, a * 1.04, wing * (sweep < 0 ? 0.51 : 0.95), f * 0.57],
    [7, 0, 0.2, w * 0.92, a * 0.93, wing * (sweep > 0 ? 0.76 : 0.25), f * 0.19],
    [bow * 0.57, 0, rise * 0.4, w * (thick ? 0.93 : 0.73), a * 0.82, wing * 0.11],
    [bow * 0.86, 0, rise * 0.86, w * (tip + 0.2), a * (tip + 0.19)],
    [bow, 0, rise, w * tip, a * tip],
    [bow + 1.35, 0, rise, w * tip * 0.57, a * tip * 0.59],
    [bow + 1.9, 0, rise, 0.2, 0.16],
  ];
  const trim: Inlay[] = sides.flatMap((s) => [
    ...strakes(s, -37, bow * 0.9, 0.65, 0.28),
    { side: s, from: -40, to: bow * 0.96, angle: -0.2, endAngle: -0.43, width: 0.25, color: 'glass', rise: 0.14 },
    { side: s, from: -29, to: bow * 0.83, angle: -0.18, endAngle: -0.39, width: 0.035, color: 'flux', rise: 0.235 },
  ]);
  shell(g, sections, 'coat', big ? 52 : 40, 4, thick ? 0.71 : sleek ? 0.99 : 0.84, trim);
  // Low smoked canopy. The leading and trailing edges dive through the outer shell.
  const p = mining ? 3 : big ? -11 : name === '启程' ? 7 : 0,
    k = big ? 0.72 : 1;
  const y = a * (mining || name === '启程' ? 0.94 : 1.04);
  shell(
    g,
    [
      [p - 20, 0, y - 2, w * 0.17, 0.8],
      [p - 9, 0, y + 0.14, w * 0.32, 2.12 * k],
      [p - 1, 0, y + 0.27, w * 0.36, 2.83 * k],
      [p + 6, 0, y + 0.09, w * 0.31, 2.02 * k],
      [p + 13, 0, y - 1.2, w * 0.08, 0.4],
    ],
    'glass',
    20,
    4,
    0.96,
    sides.map((side) => ({ side, angle: 0.42, endAngle: 0.79, from: p - 11, to: p + 7, width: 0.057, color: 'flux' })),
  );
  engine(g, 0, 0, -46, Math.min(a * 0.78, w * 0.55));
  for (const s of sides) {
    const x = w + 4.1 + (seed % 3) * 0.6,
      u = s * x;
    const z = freight || mining ? -9 : lead;
    const r = mining ? 5.2 : sleek ? 3.3 : thick ? 5.3 : 4.14;
    const py = stealth ? 0 : 1.2;
    shell(
      g,
      [
        [-40, u, py, r * 0.76, r * 0.8],
        [-35, u, py, r, r * 1.05],
        [-27, u, py + 1, r * 1.24, r * 1.19],
        [-17, u, py + 1, r * 1.2, r],
        [z * 0.6 - 8, u * 0.95, 0.4, r * 0.77, r * 0.8],
        [z, u * (sleek ? 1.26 : 0.94), rise - 1, 0.24, 0.31],
      ],
      'coat',
      20,
      4,
      0.88,
      strakes(s, -39, z - 1, 1.14, 0.13),
    );
    engine(g, u, py, -42, r * 0.76, 16);
    if (mining) miner(g, s, name, w);
    else if (name.startsWith('驿舟')) {
      // 连续货舱轮廓。行川收腰，巡渡前展，星桥让出环座，长河采用长轴双舱。
      const [fore,beam,lift,flare] = ({
        驿舟: [33,6.4,0,0], '驿舟·行川':[16,5.5,4,3],
        '驿舟·巡渡':[45,8.2,1,8], '驿舟·星桥':[24,6.1,-3,2], '驿舟·长河':[52,7.3,1,4],
      } as Record<string,number[]>)[name];
      const y=x+2;
      shell(g, [
        [-38,u,1,2.8,3.4],[-27,s*y,1,beam*.92,5.6],
        [-14,s*(y+flare*.55),lift*.7,beam,7.5],
        [fore*.2,s*(y+flare),lift,beam*1.12,7.2],
        [fore*.66,s*(y+flare),lift-1,beam*.87,5.7],
        [fore*.93,s*(y+flare*.5),-2,beam*.52,3.2],
        [fore,s*y,-2.6,.24,.24],
      ],'coat',28,4,.79,[
        {side:s,from:-30,to:fore*.84,angle:.18,endAngle:-.1,width:.42,color:'glass',rise:.16},
        {side:s,from:-26,to:fore*.8,angle:.04,endAngle:-.22,width:.045,color:'flux',rise:.23},
        {side:s,from:-18,to:fore*.64,angle:.78,endAngle:.43,width:.17,color:'band',rise:.21},
        {side:s,from:-15,to:fore*.6,angle:.98,endAngle:.63,width:.04,color:'lamp',rise:.2},
      ]);
    }
    else if (freight) liner(g, s, x, carrier, cap);
    else if (big || thick) citadel(g, s, w, a, bow, cap);
    else if (!stealth) {
      // Wingtip rises out of the mantle; its rear edge folds back into the nacelle.
      const height = thick ? 10 : sleek ? 14 : 9;
      const fin: Profile[] = [
        [-39, u * 1.42, height, 0.16, 0.16],
        [-32, u * 1.25, height * 0.68, 1.27, height * 0.29],
        [-23, u, 3, 2.36, 4.3],
        [-11, u * 0.83, 1, 1.23, 1.43],
        [-7, u * 0.69, 0.42, 0.21, 0.23],
      ];
      shell(g, fin, 'band', 12, 3, 0.9);
    }
    if ((sleek || stealth || name === '钩索') && !freight) {
      const tip = stealth ? 14 : route === 'xiangwei' || name === '钩索' ? 33 : 16;
      const reachX = w + wing * 1.24;
      shell(
        g,
        [
          [-39, s * w * 0.93, 2, 0.16, 0.16],
          [-24, s * (w + wing * 0.63), 4, wing * 0.46, 2.4],
          [-13, s * (reachX - 2), 6, 3.36, 1.6],
          [4, s * (reachX - 1), 5, 2.3, 1.55],
          [tip, s * (reachX - 4), 3, 0.12, 0.13],
        ],
        'coat',
        16,
        4,
        0.94,
        [{ side: s, angle: 0.81, from: -26, to: tip, width: 0.1, color: 'flux' }],
      );
    }
  }
  // 斧钺系进阶舰的双肩翼根与中脊沿同一方向收尖。外缘内嵌航灯。
  if (['逐锋','截潮','贯星','天衡'].includes(name)) {
    const reachX = name==='截潮' ? 26 : name==='天衡'?22:13;
    const start = name==='贯星' ? -14 : -28;
    for (const s of sides) {
      shell(g,[
        [start,s*w*.65,1,1,.6],[-5,s*w,2,w*.8,2.2],
        [12,s*reachX,3,4.7,1.8],[bow*.55,s*(reachX+2),4,3.9,1.45],
        [bow*.85,s*reachX,2,2.1,.8],[bow*.96,s*(reachX-1),1,.1,.1],
      ],'coat',20,4,.88,[
        {side:s,from:-4,to:bow*.89,angle:.38,width:.2,color:'band',rise:.16},
        {side:s,from:4,to:bow*.83,angle:.82,width:.055,color:'flux',rise:.19},
      ]);
    }
  }
  // 驿舟货舱沿轴向连续放样。后期型号有加长背舱、侧舱和嵌入式转运环。
  if (name.startsWith('驿舟')) {
    const step=['驿舟','驿舟·行川','驿舟·巡渡','驿舟·星桥','驿舟·长河'].indexOf(name);
    const tall=6+step*.86;
    shell(g,[[-35,0,-2,2,1],[-26,0,-4,w*.9,tall*.85],[-10,0,-5,w*1.18,tall],
      [18,0,-4,w*1.12,tall],[bow*.7,0,-2,w*.6,tall*.62],[bow*.9,0,rise-1,.45,.3]],
      'coat',32,5,.76,sides.flatMap(s=>strakes(s,-29,bow*.7,.6,.3)));
    if(step>0)for(const s of sides){
      const x=s*(w+3);
      shell(g,[[-29,x,1,.4,.2],[-20,x,5,3,2],[1,x,7+step,3.4,2.8],
        [16+step*3,x*.9,6,2.8,2.2],[30+step*4,x*.55,2,.25,.25]],'band',16,3,.9,
        [{side:s,angle:1.2,from:-19,to:20+step*3,width:.08,color:'lamp'}]);
    }
    if(step>=3)for(const z of step===4?[-15,12]:[4]){
      torus(g,[0,0,z],w+12,1.5,1.9,'coat',56,8);
      torus(g,[0,0,z+1.72],w+12,.63,.31,'flux',56,6);
    }
  }
  if (array || route === 'xiangwei' || name === '远渡') {
    const r = freight ? 26 : w + 8;
    torus(g, [0, 0, 12], r, 1.55, 2.14, 'band', 52);
    torus(g, [0, 0, 13.97], r, 0.32, 0.21, 'flux', 52, 6);
    for (const s of sides)
      shell(
        g,
        [
          [2, s * w, 0, 1, 1],
          [12, s * (r + w) * 0.5, 0, (r - w) * 0.61, 2.3],
          [23, s * w * 0.73, 0, 1, 1],
        ],
        dark,
        12,
        4,
      );
  }
  return g;
}

/** Low draw cost single-seat ships and utility drones. */
export function tender(name: string) {
  const g = new Yard(),
    fighter = name === '舰载机',
    heavy = /驻停|重型/.test(name);
  const n = fighter ? 2 : heavy ? 4 : 3,
    span = fighter ? 18 : heavy ? 14 : 9;
  shell(
    g,
    [
      [-20, 0, 0, 4, 4],
      [-9, 0, 0, 7, 6],
      [6, 0, 0, 6, 5],
      [fighter ? 27 : 15, 0, 0, 0.21, 0.2],
    ],
    'coat',
    16,
    3,
    0.92,
  );
  engine(g, 0, 0, -22, 4.1, 10);
  g.radial(
    n,
    (i) => {
      const reach = fighter ? 6 : 10 + ((i + codeOf(name)) % 7);
      shell(
        g,
        [
          [-19, 0, span, 0.21, 0.3],
          [-10, 0, span * 0.76, 2.69, span * 0.51],
          [0, 0, span * 0.85, 2.2, span * 0.42],
          [reach, 0, span * 0.67, 0.24, 0.2],
        ],
        'band',
        10,
        3,
        0.83,
        [{ side: 1, angle: 1.57, width: 0.19, from: -16, to: reach, color: 'flux', rise: 0.16 }],
      );
    },
    Math.PI / 2,
    'z',
  );
  if (/后勤|电子战/.test(name)) torus(g, [0, 0, 0], span * 1.36, 1.2, 0.9, 'flux', 20, 6);
  return g;
}
