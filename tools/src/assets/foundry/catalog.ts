import type { Livery } from '@xj/shared/assetManifest';
import type { ShipType } from '@xj/shared/config/types';
import type { ModelJob } from '../modelPipeline';
import { lattice, mantle } from './aliens';
import { ship, tender, type Hull } from './ships';
import { structure } from './stations';
import { objectDesign } from './objects';
import type { Yard } from './mesh';

const liveries = {
  xuanqiong: { coat: 0x465362, band: 0xb62e1c, flux: 0xff8128, lamp: 0xffdfae },
  yaoguang: { coat: 0xb7c5d2, band: 0x194a87, flux: 0x3bcaff, lamp: 0xfde7bc },
  nomos: { coat: 0x232c3a, band: 0x087775, flux: 0x38ffed, lamp: 0xc0faff },
  oseria: { coat: 0x74589a, band: 0xbb548f, flux: 0x46fdea, lamp: 0xe09aff },
  merchant: { coat: 0x94a0ad, band: 0xbe782c, flux: 0x48dbff, lamp: 0xffdb9c },
  pirate: { coat: 0x887768, band: 0xec6129, flux: 0xff5421, lamp: 0xffc688 },
  ancient: { coat: 0x817361, band: 0xbca677, flux: 0x71c7ff, lamp: 0xffde81 },
  swarm: { coat: 0x8a465a, band: 0xd48149, flux: 0xff6237, lamp: 0xffad52 },
  wreck: { coat: 0x45526a, band: 0x935038, flux: 0xff4d1a, lamp: 0xff9f48 },
} satisfies Record<string, Livery>;
const factions = { 玄穹: 'xuanqiong', 曜光: 'yaoguang', 诺摩斯: 'nomos', 奥瑟里亚: 'oseria' } as const;
const suffix = /_(玄穹|曜光|诺摩斯|奥瑟里亚)$/;
type Decor = keyof typeof liveries;
export interface Design {
  id: string;
  paint: Livery;
  make: () => Yard;
}

/** Only a trailing faction suffix means "same hull". Faction-exclusive names keep
 * their own geometry. Never key variants by a ship's translated display label. */
export function designFor(job: ModelJob & { dir: string }, spec?: ShipType): Design | undefined {
  const name = job.name.replace(suffix, '');
  const variant = job.name.match(suffix)?.[1] ?? job.name.match(/^(玄穹|曜光|诺摩斯|奥瑟里亚)空间站$/)?.[1];
  const faction = variant ? factions[variant as keyof typeof factions] : spec?.faction;
  const palette: Decor =
    faction ??
    (/荒巢|荒潮|巢卫|巢母|噬骨|甲背|吐酸|裂颚/.test(name)
      ? 'swarm'
      : /哨卫|守门人|刻铭者|巨柱|铸造|苏醒|遗迹|织纹/.test(name)
        ? 'ancient'
        : /无旗|夺货者|毒舌|屠夫|铁砧|红喙|锚头|余烬|劫掠|截道|刃齿/.test(name)
          ? 'pirate'
          : 'merchant');
  const paint = liveries[name.startsWith('舰船残骸_') ? 'wreck' : palette];
  if (job.dir === '舰船') {
    const h: Hull = {
      name,
      role: spec?.class ?? 'npc',
      length: job.targetLength ?? 100,
      route: spec?.route ?? undefined,
      faction: variant ? undefined : (faction ?? undefined),
    };
    return {
      id: name,
      paint,
      make: () =>
        h.faction === 'nomos' || palette === 'ancient'
          ? lattice(h)
          : h.faction === 'oseria' || palette === 'swarm'
            ? mantle(h)
            : ship(h),
    };
  }
  if (/^(无人机_|舰载机)/.test(name)) return { id: name, paint, make: () => tender(name) };
  const make = objectDesign(name) ?? structure(name);
  if (make) return { id: name, paint, make };
}
