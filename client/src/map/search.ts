import type { StarMap } from '@xj/shared/world/starMap';

/**
 * 地图搜索（《操作与界面设计》6.1：星系、星域、空间站名，支持拼音首字母）。
 * 星系自带 `py`；星域和空间站名用下面的首字母表现算（表由 pinyin-pro 对星图里出现的字生成）。
 */
const INITIAL_TABLE =
  '一y万w三s丝s中z乾q二e五w亚y京j伊y光g六l关g初c区q华h卡k原y台t四s圃p坤k垒l垣y城c域y堡b塔t塞s境j墨m奥a威w娜n尔e岭l岳y峰f川c巢c巽x希x序x庭t弥m恩e戈g戍s拉l摩m斯s明m星x昭z晖h晴q曜y朔s枢s欧o武w段d洛l洲z流l清q港g湾w澜l烈l熙x独d玄x琉l瑟s瑶y璃l畿j疆j皎j砺l穹q空k立l站z素s维w缇t羽y艮g苍c苑y苗m茵y荒h莉l莫m菈l营y萨s蕾l薇w衡h诺n象x赤c赫h辉h里l钧j铁t锋f镇z镜j门m间j阳y隘a霁j霆t霞x风f骁x鲁l';

const HAN = /[一-鿿]/;
const INITIALS = new Map<string, string>();
for (let i = 0; i + 1 < INITIAL_TABLE.length; i += 2) INITIALS.set(INITIAL_TABLE[i], INITIAL_TABLE[i + 1]);

export type SearchKind = 'system' | 'region' | 'station';

export interface SearchEntry {
  kind: SearchKind;
  id: number;
  name: string;
  /** 拼音首字母（小写） */
  py: string;
  /** 辅助说明（所在星域 / 星系） */
  hint: string;
}

export const SEARCH_KIND_NAME: Record<SearchKind, string> = { system: '星系', region: '星域', station: '空间站' };

/** 名称的拼音首字母：汉字取首字母，字母数字原样（小写），其他符号省略。表里没有的汉字跳过。 */
export function initials(name: string, extra?: Map<string, string>): string {
  let out = '';
  for (const c of name) {
    if (/[0-9a-zA-Z]/.test(c)) out += c.toLowerCase();
    else {
      const k = extra?.get(c) ?? INITIALS.get(c);
      if (k) out += k;
    }
  }
  return out;
}

/** 从星系名和它的 `py` 对齐学到的“字 → 首字母”（补表里没有的字）。 */
function learnFromSystems(map: StarMap): Map<string, string> {
  const m = new Map<string, string>();
  for (const s of Object.values(map.systems)) {
    const chars = [...s.name].filter((c) => /[0-9a-zA-Z]/.test(c) || HAN.test(c));
    const letters = [...s.py];
    if (chars.length !== letters.length) continue;
    chars.forEach((c, i) => {
      if (HAN.test(c) && !m.has(c)) m.set(c, letters[i]);
    });
  }
  return m;
}

export function buildSearchIndex(map: StarMap): SearchEntry[] {
  const learned = learnFromSystems(map);
  const out: SearchEntry[] = [];
  for (const s of Object.values(map.systems)) {
    out.push({ kind: 'system', id: s.id, name: s.name, py: s.py, hint: map.regions[s.regionId]?.name ?? '' });
  }
  for (const r of Object.values(map.regions)) {
    out.push({ kind: 'region', id: r.id, name: r.name, py: initials(r.name, learned), hint: `${r.systemIds.length} 个星系` });
  }
  for (const st of Object.values(map.stations)) {
    out.push({ kind: 'station', id: st.id, name: st.name, py: initials(st.name, learned), hint: map.systems[st.systemId]?.name ?? '' });
  }
  return out;
}

const KIND_ORDER: Record<SearchKind, number> = { system: 0, region: 1, station: 2 };

/**
 * 搜索：名称包含查询串，或拼音首字母包含查询串（只对字母数字查询）。
 * 排序：名称完全相同 > 名称开头 > 首字母完全相同 > 首字母开头 > 名称包含 > 首字母包含；同档按星系、星域、空间站，再按名称长度。
 */
export function searchMap(index: SearchEntry[], query: string, limit = 10): SearchEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const ascii = /^[0-9a-z]+$/.test(q);
  const scored: { e: SearchEntry; score: number }[] = [];
  for (const e of index) {
    const name = e.name.toLowerCase();
    let score = -1;
    if (name === q) score = 0;
    else if (name.startsWith(q)) score = 1;
    else if (ascii && e.py === q) score = 2;
    else if (ascii && e.py.startsWith(q)) score = 3;
    else if (name.includes(q)) score = 4;
    else if (ascii && e.py.includes(q)) score = 5;
    if (score >= 0) scored.push({ e, score });
  }
  scored.sort((a, b) => a.score - b.score || KIND_ORDER[a.e.kind] - KIND_ORDER[b.e.kind] || a.e.name.length - b.e.name.length || a.e.id - b.e.id);
  return scored.slice(0, limit).map((x) => x.e);
}
