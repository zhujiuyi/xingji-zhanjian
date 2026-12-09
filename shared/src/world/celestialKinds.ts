/** 恒星类型（《宇宙结构与社交设计》2.1） */
export type StarKind =
  | 'yellowDwarf'
  | 'orangeDwarf'
  | 'redDwarf'
  | 'whiteDwarf'
  | 'redGiant'
  | 'binary'
  | 'blueGiant'
  | 'neutron'
  | 'blackHole';

/** 星球类型（《宇宙结构与社交设计》3.1） */
export type PlanetKind = 'terran' | 'ocean' | 'rock' | 'desert' | 'ice' | 'lava' | 'gas' | 'storm' | 'relic';

export const STAR_KIND_NAME: Record<StarKind, string> = {
  yellowDwarf: '黄矮星',
  orangeDwarf: '橙矮星',
  redDwarf: '红矮星',
  whiteDwarf: '白矮星',
  redGiant: '红巨星',
  binary: '双星',
  blueGiant: '蓝巨星',
  neutron: '中子星',
  blackHole: '黑洞残迹',
};

export const PLANET_KIND_NAME: Record<PlanetKind, string> = {
  terran: '类地星球',
  ocean: '海洋星球',
  rock: '岩石星球',
  desert: '荒漠星球',
  ice: '冰封星球',
  lava: '熔岩星球',
  gas: '气态巨行星',
  storm: '风暴星球',
  relic: '遗迹星球',
};
