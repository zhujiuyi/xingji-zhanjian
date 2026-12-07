import { AU } from '@xj/shared/formulas/motion';
import type { Vec3 } from '@xj/shared/math/vec3';
import type { CelestialKind } from '@xj/shared/protocol/messages';

export interface CelestialDef {
  name: string;
  celestial: CelestialKind;
  pos: Vec3;
  radius: number;
  visual: string;
}

export interface SystemLayout {
  name: string;
  skybox: string;
  celestials: CelestialDef[];
  /** 异常空间信标位置（M0 一个） */
  anomalies: { pos: Vec3 }[];
  /** 玩家出生点 */
  spawn: Vec3;
}

const au = (x: number, y: number, z: number): Vec3 => ({ x: x * AU, y: y * AU, z: z * AU });

/**
 * M0 固定星系：玄穹帝国新手星系“砺锋”（《世界观设定》）。
 * 坐标单位 m，恒星在原点。行星间距 1～20 AU。
 */
export const LIFENG: SystemLayout = {
  name: '砺锋',
  skybox: '天空盒_玄穹象限',
  celestials: [
    { name: '砺锋', celestial: 'star', pos: au(0, 0, 0), radius: 6.5e8, visual: '恒星_黄矮星' },
    { name: '砺锋 I', celestial: 'planet', pos: au(0.6, 0.01, 0.5), radius: 2.4e6, visual: '行星_熔岩_1' },
    { name: '砺锋 II', celestial: 'planet', pos: au(-1.3, 0.02, 1.6), radius: 6.1e6, visual: '行星_类地_1' },
    { name: '砺锋 III', celestial: 'planet', pos: au(3.8, -0.05, -2.2), radius: 5.8e7, visual: '行星_气态巨行星_1' },
    { name: '砺锋 IV', celestial: 'planet', pos: au(-7.5, 0.1, -6.0), radius: 3.9e6, visual: '行星_冰封_1' },
    { name: '砺锋 小行星带 1', celestial: 'asteroidBelt', pos: au(2.4, 0, 2.6), radius: 20_000, visual: '小行星_圆' },
    { name: '星门（通往 铁誓）', celestial: 'stargate', pos: au(-1.2, 0.03, 1.65), radius: 2_500, visual: '星门' },
  ],
  anomalies: [{ pos: au(2.5, 0.01, 2.45) }],
  // 出生在星门附近 30 km
  spawn: { x: -1.2 * AU + 30_000, y: 0.03 * AU, z: 1.65 * AU },
};
