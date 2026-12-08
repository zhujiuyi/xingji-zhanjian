import { AU } from '@xj/shared/formulas/motion';
import type { Vec3 } from '@xj/shared/math/vec3';
import type { PlanetKind, StarKind, ZoneKind } from '@xj/shared/world/starMap';
import type { ContentKind, MapGenParams, PlanetTypeDef } from './params';
import { randInt, shuffle, uniform, weighted, type Rng } from './rng';

export interface PlanetContent {
  type: PlanetKind;
  /** 轨道半径（m） */
  orbitR: number;
  pos: Vec3;
  radius: number;
  moons: { pos: Vec3; radius: number }[];
  /** 贴图变体 1～3 */
  variant: number;
}

export interface SystemContent {
  star: StarKind;
  planets: PlanetContent[];
  belts: Vec3[];
  /** 空间站：所在行星序号、位置、离站方向 */
  stations: { planet: number; pos: Vec3; exitDir: Vec3 }[];
}

export interface ContentSpec {
  kind: ContentKind;
  zone: ZoneKind;
  isRegionCapital: boolean;
  /** 核心星域里指定放遗迹星球的星系 */
  hasRelic: boolean;
}

const round = (p: Vec3): Vec3 => ({ x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) });

/** 水平面（XZ）上的随机单位向量，带一点倾斜。 */
function flatDir(rng: Rng, tiltDeg = 3): Vec3 {
  const t = uniform(rng, 0, Math.PI * 2);
  const e = (uniform(rng, -tiltDeg, tiltDeg) * Math.PI) / 180;
  return { x: Math.cos(t) * Math.cos(e), y: Math.sin(e), z: Math.sin(t) * Math.cos(e) };
}

/** 星球类型是否能出现在该区域（3.1：遗迹星球除核心星域指定的 1 颗外只在深荒）。 */
function planetAllowed(p: PlanetTypeDef, zone: ZoneKind): boolean {
  return p.key !== 'relic' || zone === 'deepWild';
}

/** 生成一个星系的天体（2.1、2.2、2.4、3.1）。 */
export function generateContent(params: MapGenParams, spec: ContentSpec, rng: Rng): SystemContent {
  const wild = spec.zone === 'nearWild' || spec.zone === 'deepWild';
  const stars = params.starTypes.filter(
    (s) => s.zones === 'all' || (s.zones === 'wild' && wild) || (s.zones === 'deep' && spec.zone === 'deepWild'),
  );
  const star = weighted(rng, stars, (s) => s.weight);
  const rule = params.content[spec.kind];

  // 行星数：2.2 区间随机，再加 2.1 修正，夹回区间
  const n = Math.max(rule.planets[0], Math.min(rule.planets[1], randInt(rng, rule.planets[0], rule.planets[1]) + star.planetMod));
  const L = params.layout;
  const inner = uniform(rng, L.innerOrbitAU[0], L.innerOrbitAU[1]) * AU;
  const outer = uniform(rng, L.outerOrbitAU[0], L.outerOrbitAU[1]) * AU;
  const types = Object.values(params.planetTypes).filter((p) => planetAllowed(p, spec.zone));
  const planets: PlanetContent[] = [];
  for (let k = 0; k < n; k++) {
    const orbitR = n === 1 ? inner : inner * Math.pow(outer / inner, k / (n - 1));
    const def = weighted(rng, types, (p) => p.weight);
    const dir = flatDir(rng, 2);
    planets.push({
      type: def.key,
      orbitR,
      pos: round({ x: dir.x * orbitR, y: dir.y * orbitR, z: dir.z * orbitR }),
      radius: 0,
      moons: [],
      variant: randInt(rng, 1, 3),
    });
  }
  if (spec.hasRelic) planets[randInt(rng, 0, n - 1)].type = 'relic';
  for (const p of planets) {
    const def = params.planetTypes[p.type];
    p.radius = Math.round(uniform(rng, def.radiusKm[0], def.radiusKm[1]) * 1000);
    const moons = randInt(rng, def.moons[0], def.moons[1]);
    for (let m = 0; m < moons; m++) {
      const d = flatDir(rng, 10);
      const r = p.radius * uniform(rng, 8, 30);
      p.moons.push({
        pos: round({ x: p.pos.x + d.x * r, y: p.pos.y + d.y * r, z: p.pos.z + d.z * r }),
        radius: Math.round(uniform(rng, 300_000, Math.min(2_500_000, p.radius * 0.4))),
      });
    }
  }

  // 小行星带：放在相邻行星轨道之间
  const belts: Vec3[] = [];
  const nb = randInt(rng, rule.belts[0], rule.belts[1]);
  for (let b = 0; b < nb; b++) {
    const g = randInt(rng, 0, Math.max(0, n - 2));
    const r = n > 1 ? Math.sqrt(planets[g].orbitR * planets[g + 1].orbitR) : planets[0].orbitR * 1.5;
    const d = flatDir(rng, 2);
    belts.push(round({ x: d.x * r, y: d.y * r, z: d.z * r }));
  }

  // 空间站：某颗行星外 50～200 km（从地表算），离站方向背向行星；一颗行星最多一座
  let ns = spec.kind === 'fief' && spec.isRegionCapital ? (rule.regionCapitalStations ?? rule.stations) : rule.stations;
  const indie = rng() < params.universe.independentStationChance;
  if (spec.kind === 'wild') ns = indie ? 1 : 0;
  const hosts = shuffle(
    rng,
    planets.map((_, i) => i),
  ).slice(0, ns);
  hosts.sort((a, b) => a - b);
  const stations = hosts.map((i) => {
    const p = planets[i];
    const d = flatDir(rng, 5);
    const r = p.radius + uniform(rng, L.stationOffsetKm[0], L.stationOffsetKm[1]) * 1000;
    return {
      planet: i,
      pos: round({ x: p.pos.x + d.x * r, y: p.pos.y + d.y * r, z: p.pos.z + d.z * r }),
      exitDir: { x: +d.x.toFixed(6), y: +d.y.toFixed(6), z: +d.z.toFixed(6) },
    };
  });

  return { star: star.key, planets, belts, stations };
}

/** 无主区资源总值的单颗星球贡献（工程决定 23）：四项潜力星级之和 × 类型系数（遗迹 2，其余 1）。 */
export function planetResourceValue(params: MapGenParams, type: PlanetKind): number {
  const p = params.planetTypes[type].potentials;
  return (p[0] + p[1] + p[2] + p[3]) * (type === 'relic' ? 2 : 1);
}
